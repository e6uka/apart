import util from "node:util";
import { BoundedMap, deferred, pushBounded, StateMachine } from "../shared/async";

type Send = <T = Record<string, any>>(method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<T>;
type Emit = (event: WatchEvent, value: unknown) => void;
type Log = (text: string) => void;
type Params = Record<string, any>;
type Listener = (value: any) => unknown;

export type WatchEvent = "console" | "pageerror" | "request" | "response" | "requestfinished" | "requestfailed" | "websocket";
export const CONSOLE_EVENTS: WatchEvent[] = ["console", "pageerror"];
export const NETWORK_EVENTS: WatchEvent[] = ["request", "response", "requestfinished", "requestfailed", "websocket"];
export const NETWORK_ENABLE_PARAMS = { maxPostDataSize: 10 * 1024 * 1024 };

const MAX_BUFFERED = 200;
const MAX_SEEN_KEYS = 5000;
const MAX_PENDING_KEYS = 1000;
const EXTRA_INFO_GRACE_MS = 1000;
const EXTRA_INFO_WAIT_MS = 3000;
const MAX_RECENT_REQUESTS = 500;
const MAX_DOCUMENTS = 20;
const MAX_SOCKETS = 1000;
const MAX_SKIPPED_REQUESTS = 1000;
const MAX_QUEUED_EXTRAS = 20;
const CONSOLE_METHODS = new Set(["Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded"]);
const LOG_LEVELS: Record<string, string> = { verbose: "debug", info: "info", warning: "warning", error: "error" };
const RESOURCE_TYPES: Record<string, string> = { XHR: "xhr", EventSource: "eventsource", WebSocket: "websocket", TextTrack: "texttrack", CSPViolationReport: "cspviolationreport" };

interface RemoteObject { type: string; objectId?: string; subtype?: string; value?: unknown; unserializableValue?: string; description?: string; className?: string; preview?: ObjectPreview }
interface ObjectPreview { type: string; subtype?: string; description?: string; overflow?: boolean; properties?: { name: string; type: string; subtype?: string; value?: string; valuePreview?: ObjectPreview }[]; entries?: { key?: ObjectPreview; value: ObjectPreview }[] }
interface CallFrame { url: string; lineNumber: number; columnNumber: number }
export interface ConsoleLocation { url: string; lineNumber: number; columnNumber: number }
export interface RequestTiming {
  startTime: number; domainLookupStart: number; domainLookupEnd: number; connectStart: number; secureConnectionStart: number;
  connectEnd: number; requestStart: number; responseStart: number; responseEnd: number;
}

function lowerKeys(headers: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = name.toLowerCase();
    out[key] = key in out ? `${out[key]}\n${String(value)}` : String(value);
  }
  return out;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

function previewValue(property: { type: string; subtype?: string; value?: string; valuePreview?: ObjectPreview }): unknown {
  if (property.valuePreview) return fromPreview(property.valuePreview);
  switch (property.type) {
    case "number": return Number(property.value);
    case "boolean": return property.value === "true";
    case "undefined": return undefined;
    case "object": return property.subtype === "null" ? null : property.value;
    default: return property.value;
  }
}

function fromPreview(preview: ObjectPreview): unknown {
  if (preview.entries && (preview.subtype === "map" || preview.subtype === "set")) {
    return preview.subtype === "map"
      ? Object.fromEntries(preview.entries.map((entry) => [String(entry.key ? fromPreview(entry.key) : ""), fromPreview(entry.value)]))
      : preview.entries.map((entry) => fromPreview(entry.value));
  }
  if (!preview.properties) return preview.description;
  if (preview.subtype === "array" || preview.subtype === "typedarray") return preview.properties.filter((p) => /^\d+$/.test(p.name)).map(previewValue);
  if (preview.subtype === "error" || preview.subtype === "regexp" || preview.subtype === "date" || preview.subtype === "node" || preview.type === "function") return preview.description;
  return Object.fromEntries(preview.properties.map((property) => [property.name, previewValue(property)]));
}

function plainValue(object: RemoteObject): unknown {
  if (object.type === "undefined") return undefined;
  if (object.unserializableValue !== undefined) {
    if (object.type === "bigint") return object.unserializableValue;
    return Number(object.unserializableValue);
  }
  if ("value" in object) return object.value;
  if (object.subtype === "null") return null;
  if (object.preview) return fromPreview(object.preview);
  return object.description ?? `[${object.type}]`;
}

function textOf(object: RemoteObject): string {
  if (object.type === "string") return String(object.value);
  if (object.type === "undefined") return "undefined";
  if (object.unserializableValue !== undefined) return object.unserializableValue;
  if ("value" in object && object.type !== "object") return String(object.value);
  if (object.subtype === "null") return "null";
  if (object.type === "function" || object.subtype === "error" || object.subtype === "regexp" || object.subtype === "date" || object.subtype === "node") return object.description ?? "";
  if (object.preview) {
    const value = fromPreview(object.preview);
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch { return object.description ?? ""; }
  }
  return object.description ?? `[${object.type}]`;
}

function formatConsole(args: RemoteObject[]): string {
  if (!args.length) return "";
  const [first, ...rest] = args;
  if (first.type !== "string" || !/%[sdifoOc]/.test(String(first.value))) return args.map(textOf).join(" ");
  let index = 0;
  const head = String(first.value).replace(/%([sdifoOc%])/g, (token, kind: string) => {
    if (kind === "%") return "%";
    if (index >= rest.length) return token;
    const arg = rest[index++];
    if (kind === "c") return "";
    if (kind === "d" || kind === "i") return String(Math.trunc(Number(plainValue(arg))));
    if (kind === "f") return String(Number(plainValue(arg)));
    return textOf(arg);
  });
  return [head, ...rest.slice(index).map(textOf)].join(" ");
}

function locationFrom(frames: CallFrame[] | undefined, fallback?: Partial<ConsoleLocation>): ConsoleLocation {
  const top = frames?.[0];
  return { url: top?.url ?? fallback?.url ?? "", lineNumber: top?.lineNumber ?? fallback?.lineNumber ?? 0, columnNumber: top?.columnNumber ?? fallback?.columnNumber ?? 0 };
}

function urlMatches(pattern: string | RegExp | ((url: string) => unknown), url: string): unknown {
  if (typeof pattern === "function") return pattern(url);
  if (Object.prototype.toString.call(pattern) === "[object RegExp]") {
    const regex = pattern as RegExp;
    regex.lastIndex = 0;
    return regex.test(url);
  }
  const glob = String(pattern);
  if (url === glob) return true;
  if (!/[*?]/.test(glob)) return false;
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(url);
}

function pathOf(headers: Record<string, unknown>): string | null {
  const path = headers[":path"];
  return typeof path === "string" ? path : null;
}

function requestPath(request: { url(): string }): string {
  try {
    const url = new URL(request.url());
    return url.pathname + url.search;
  } catch {
    return request.url();
  }
}

export function requestMatcher(match: string | RegExp | ((value: any) => unknown)): (value: { url(): string }) => unknown {
  if (typeof match === "function") return match;
  return (value) => urlMatches(match, value.url());
}

export class ConsoleMessage {
  constructor(
    private readonly kind: string,
    private message: string,
    private values: unknown[],
    private readonly where: ConsoleLocation,
    private readonly origin: string,
    private readonly time: number,
  ) {}

  type(): string { return this.kind; }
  text(): string { return this.message; }
  args(): unknown[] { return this.values; }
  location(): ConsoleLocation { return this.where; }
  source(): string { return this.origin; }
  timestamp(): number { return this.time; }
  toString(): string { return this.message; }
  toJSON() { return { type: this.kind, text: this.message, source: this.origin, location: this.where, timestamp: this.time }; }
  [util.inspect.custom]() { return `ConsoleMessage(${this.kind}: ${this.message})`; }

  _refresh(args: RemoteObject[]): void {
    const message = formatConsole(args);
    const values = args.map(plainValue);
    this.message = message;
    this.values = values;
  }
}

type RequestPhase = "pending" | "responded" | "finished" | "failed";

export class Request {
  private readonly phase = new StateMachine<RequestPhase>("pending", { allowed: { pending: ["responded", "finished", "failed"], responded: ["finished", "failed"], finished: [], failed: [] } });
  private extraHeaders: Record<string, string> | null = null;
  private answer: Response | null = null;
  private failed: { errorText: string } | null = null;
  private next: Request | null = null;
  private cached = false;
  private endTime = -1;
  private readonly answered = deferred<Response | null>();
  private readonly ended = deferred<void>();
  private readonly extraArrived = deferred<void>();
  _seq = 0;

  constructor(private readonly info: Params, readonly sessionId: string | undefined, private readonly previous: Request | null) {
    if (previous) previous.next = this;
  }

  get id(): string { return String(this.info.requestId); }
  url(): string { return String(this.info.request.url) + (this.info.request.urlFragment ?? ""); }
  method(): string { return String(this.info.request.method); }
  headers(): Record<string, string> { return lowerKeys(this.info.request.headers); }
  async allHeaders(): Promise<Record<string, string>> {
    if (!this.extraHeaders) {
      const response = await Promise.race([this.answered.promise, wait(EXTRA_INFO_GRACE_MS).then(() => null)]);
      if (response?._expectsExtra() && !this.phase.is("finished", "failed")) await Promise.race([this.extraArrived.promise, this.ended.promise, wait(EXTRA_INFO_WAIT_MS)]);
    }
    return { ...this.headers(), ...(this.extraHeaders ?? {}) };
  }
  async headerValue(name: string): Promise<string | null> { return (await this.allHeaders())[name.toLowerCase()] ?? null; }
  postDataBuffer(): Buffer | null {
    const request = this.info.request;
    if (Array.isArray(request.postDataEntries) && request.postDataEntries.length) {
      return Buffer.concat(request.postDataEntries.map((entry: { bytes?: string }) => Buffer.from(entry.bytes ?? "", "base64")));
    }
    return typeof request.postData === "string" ? Buffer.from(request.postData) : null;
  }
  postData(): string | null { return this.postDataBuffer()?.toString("utf8") ?? null; }
  postDataJSON(): unknown {
    const data = this.postData();
    if (data === null) return null;
    if ((this.headers()["content-type"] ?? "").includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(data));
    try {
      return JSON.parse(data);
    } catch {
      throw new Error(`The payload of ${this.method()} ${this.url()} is not JSON`);
    }
  }
  resourceType(): string {
    const type = String(this.info.type ?? "Other");
    return RESOURCE_TYPES[type] ?? type.toLowerCase();
  }
  isNavigationRequest(): boolean { return this.info.requestId === this.info.loaderId && this.info.type === "Document"; }
  frameId(): string | null { return this.info.frameId ?? null; }
  initiator(): { type: string; url?: string } { return { type: String(this.info.initiator?.type ?? "other"), ...(this.info.initiator?.url ? { url: this.info.initiator.url } : {}) }; }
  redirectedFrom(): Request | null { return this.previous; }
  redirectedTo(): Request | null { return this.next; }
  failure(): { errorText: string } | null { return this.failed; }
  response(): Promise<Response | null> { return this.answered.promise; }
  wallTime(): number { return Number(this.info.wallTime ?? 0) * 1000; }
  timing(): RequestTiming {
    const timing = this.answer?.rawTiming();
    const offset = (value: number | undefined) => (typeof value === "number" && value >= 0 ? value : -1);
    const responseEnd = this.endTime >= 0 && timing ? (this.endTime - timing.requestTime) * 1000 : -1;
    return {
      startTime: this.wallTime(),
      domainLookupStart: offset(timing?.dnsStart), domainLookupEnd: offset(timing?.dnsEnd),
      connectStart: offset(timing?.connectStart), secureConnectionStart: offset(timing?.sslStart), connectEnd: offset(timing?.connectEnd),
      requestStart: offset(timing?.sendStart), responseStart: offset(timing?.receiveHeadersEnd), responseEnd,
    };
  }
  toJSON() { return { method: this.method(), url: this.url(), resourceType: this.resourceType(), status: this.answer?.status() ?? null, failure: this.failed?.errorText ?? null }; }
  [util.inspect.custom]() { return `Request(${this.method()} ${this.url()}${this.answer ? ` ${this.answer.status()}` : ""}${this.failed ? ` ${this.failed.errorText}` : ""})`; }

  _hasExtra(): boolean { return this.extraHeaders !== null; }
  _setExtra(headers: Record<string, unknown>): void {
    this.extraHeaders = lowerKeys(headers);
    this.extraArrived.resolve();
  }
  _markCached(): void { this.cached = true; }
  _wasCached(): boolean { return this.cached; }
  _response(): Response | null { return this.answer; }
  _canRespond(): boolean { return this.phase.is("pending"); }
  _respond(response: Response): boolean {
    if (!this.phase.go("responded")) return false;
    this.answer = response;
    this.answered.resolve(response);
    return true;
  }
  _finish(timestamp: number): boolean {
    if (!this.phase.go("finished")) return false;
    this.endTime = timestamp;
    this.answered.resolve(null);
    this.answer?._settle(null);
    this.ended.resolve();
    return true;
  }
  _fail(errorText: string): boolean {
    if (!this.phase.go("failed")) return false;
    this.failed = { errorText };
    this.answered.resolve(null);
    this.answer?._settle(errorText);
    this.ended.resolve();
    return true;
  }
}

export class Response {
  private extraHeaders: Record<string, string> | null = null;
  private extraStatus: number | null = null;
  private failure: string | null | undefined = undefined;
  private bodyBytes: Promise<Buffer> | null = null;
  private readonly done = deferred<string | null>();
  private readonly extraArrived = deferred<void>();

  constructor(private readonly info: Params, private readonly owner: Request, private readonly send: Send, private readonly isRedirect: boolean, private readonly hasExtraInfo: boolean) {}

  url(): string { return String(this.info.url); }
  status(): number { return Number(this.extraStatus ?? this.info.status); }
  statusText(): string { return String(this.info.statusText ?? ""); }
  ok(): boolean { return this.status() === 0 || (this.status() >= 200 && this.status() <= 299); }
  headers(): Record<string, string> { return lowerKeys(this.info.headers); }
  async allHeaders(): Promise<Record<string, string>> {
    if (!this.extraHeaders && this.hasExtraInfo) await Promise.race([this.extraArrived.promise, wait(EXTRA_INFO_WAIT_MS)]);
    return { ...this.headers(), ...(this.extraHeaders ?? {}) };
  }
  async headerValue(name: string): Promise<string | null> { return (await this.allHeaders())[name.toLowerCase()] ?? null; }
  request(): Request { return this.owner; }
  mimeType(): string { return String(this.info.mimeType ?? ""); }
  protocol(): string { return String(this.info.protocol ?? ""); }
  fromCache(): boolean { return Boolean(this.info.fromDiskCache || this.info.fromPrefetchCache || this.owner._wasCached()); }
  fromServiceWorker(): boolean { return Boolean(this.info.fromServiceWorker); }
  serverAddr(): { ipAddress: string; port: number } | null {
    return this.info.remoteIPAddress ? { ipAddress: String(this.info.remoteIPAddress), port: Number(this.info.remotePort ?? 0) } : null;
  }
  securityDetails(): { protocol: string; subjectName: string; issuer: string; validFrom: number; validTo: number } | null {
    const details = this.info.securityDetails;
    return details ? { protocol: details.protocol, subjectName: details.subjectName, issuer: details.issuer, validFrom: details.validFrom, validTo: details.validTo } : null;
  }
  async finished(): Promise<Error | null> {
    const failure = await this.done.promise;
    return failure ? new Error(failure) : null;
  }
  body(): Promise<Buffer> {
    this.bodyBytes ??= this.readBody();
    return this.bodyBytes;
  }
  async text(): Promise<string> { return (await this.body()).toString("utf8"); }
  async json(): Promise<unknown> {
    const text = await this.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`The response from ${this.url()} is not JSON: ${text.slice(0, 80)}`);
    }
  }
  toJSON() { return { status: this.status(), url: this.url(), mimeType: this.mimeType() }; }
  [util.inspect.custom]() { return `Response(${this.status()} ${this.url()})`; }

  rawTiming(): { requestTime: number; dnsStart: number; dnsEnd: number; connectStart: number; connectEnd: number; sslStart: number; sendStart: number; receiveHeadersEnd: number } | undefined {
    return this.info.timing;
  }
  _hasExtra(): boolean { return this.extraHeaders !== null; }
  _expectsExtra(): boolean { return this.hasExtraInfo; }
  _isRedirect(): boolean { return this.isRedirect; }
  _setExtra(extra: Params): void {
    this.extraHeaders = lowerKeys(extra.headers);
    if (typeof extra.statusCode === "number") this.extraStatus = extra.statusCode;
    this.extraArrived.resolve();
  }
  _settle(failure: string | null): void {
    if (this.failure !== undefined) return;
    this.failure = failure;
    this.done.resolve(failure);
  }

  private async readBody(): Promise<Buffer> {
    if (this.isRedirect) throw new Error(`${this.url()} answered with a redirect (${this.status()}), which has no body`);
    const failure = await this.done.promise;
    if (failure) throw new Error(`The body of ${this.url()} is unavailable: the request failed with ${failure}`);
    try {
      const result = await this.send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId: this.owner.id }, this.owner.sessionId);
      return Buffer.from(result.body, result.base64Encoded ? "base64" : "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Chrome no longer has the body of ${this.url()} (${reason}). Read bodies inside the response handler, before the page navigates away.`);
    }
  }
}

export class WebSocket {
  private closed = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(private readonly address: string, private readonly log: Log) {}

  url(): string { return this.address; }
  isClosed(): boolean { return this.closed; }
  on(event: string, listener: Listener): this {
    if (!["framesent", "framereceived", "close", "socketerror"].includes(event)) throw new Error(`Unsupported websocket event: ${event}. Supported: framesent, framereceived, close, socketerror`);
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
    return this;
  }
  once(event: string, listener: Listener): this {
    const wrapper: Listener = (value) => {
      this.off(event, wrapper);
      return listener(value);
    };
    return this.on(event, wrapper);
  }
  off(event: string, listener: Listener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  toJSON() { return { url: this.address, closed: this.closed }; }
  [util.inspect.custom]() { return `WebSocket(${this.address}${this.closed ? " closed" : ""})`; }

  _emit(event: string, value: unknown): void {
    if (event === "close") this.closed = true;
    for (const listener of Array.from(this.listeners.get(event) ?? [])) {
      Promise.resolve().then(() => listener(value)).catch((error) => this.log(`[websocket ${event} handler failed: ${error instanceof Error ? error.message : String(error)}]`));
    }
  }
}

function pageError(details: Params): Error {
  const description: string = details.exception?.description ?? (details.exception?.value !== undefined ? String(details.exception.value) : details.text ?? "Uncaught error");
  const firstLine = description.split("\n")[0];
  const match = firstLine.match(/^([A-Za-z_$][\w$]*): ([\s\S]*)$/);
  const error = new Error(match ? match[2] : firstLine);
  error.name = match ? match[1] : details.exception?.className ?? "Error";
  error.stack = description;
  return error;
}

type Toggle = "off" | "enabling" | "on";

export class Watcher {
  private consoleState: Toggle = "off";
  private consoleFlight: Promise<void> | null = null;
  private networkState: Toggle = "off";
  private networkFlight: Promise<void> | null = null;
  private liveSince = Infinity;
  private replaying = 0;
  private readonly enriching = new Set<Promise<void>>();
  private readonly messages: ConsoleMessage[] = [];
  private readonly errors: Error[] = [];
  private readonly counts = new BoundedMap<string, number>(MAX_SEEN_KEYS);
  private replayCounts = new Map<string, number>();
  private readonly ownContexts = new Set<string>();
  private readonly inflight = new Map<string, Request>();
  private readonly recent = new BoundedMap<string, Request>(MAX_RECENT_REQUESTS);
  private readonly skipped = new BoundedMap<string, true>(MAX_SKIPPED_REQUESTS);
  private readonly pendingRequestExtra = new BoundedMap<string, Record<string, unknown>[]>(MAX_PENDING_KEYS);
  private readonly pendingResponseExtra = new BoundedMap<string, Params[]>(MAX_PENDING_KEYS);
  private readonly sockets = new BoundedMap<string, WebSocket>(MAX_SOCKETS, (_key, socket) => socket._emit("close", undefined));
  private readonly documents = new BoundedMap<string, Request>(MAX_DOCUMENTS);
  private requestCount = 0;

  constructor(private readonly send: Send, private readonly emit: Emit, private readonly log: Log) {}

  get consoleOn(): boolean { return this.consoleState !== "off"; }
  get networkOn(): boolean { return this.networkState !== "off"; }

  navigated(): void {
    this.messages.length = 0;
    this.errors.length = 0;
    this.counts.clear();
    this.replayCounts.clear();
  }

  consoleMessages(): ConsoleMessage[] { return [...this.messages]; }
  pageErrors(): Error[] { return [...this.errors]; }

  setConsole(on: boolean, sessions: (string | undefined)[]): Promise<void> {
    if (!on) {
      if (this.consoleState === "off") return Promise.resolve();
      this.consoleState = "off";
      this.ownContexts.clear();
      return Promise.all(sessions.map((sessionId) => this.disableConsole(sessionId))).then(() => undefined);
    }
    if (this.consoleState === "on") return Promise.resolve();
    if (this.consoleState === "enabling" && this.consoleFlight) return this.consoleFlight;
    this.consoleState = "enabling";
    const flight = this.enableAllConsole(sessions).finally(() => {
      if (this.consoleFlight === flight) this.consoleFlight = null;
    });
    this.consoleFlight = flight;
    return flight;
  }

  startNetwork(sessions: (string | undefined)[]): Promise<void> {
    if (this.networkState === "on") return Promise.resolve();
    if (this.networkState === "enabling" && this.networkFlight) return this.networkFlight;
    this.networkState = "enabling";
    const flight = this.enableAllNetwork(sessions).finally(() => {
      if (this.networkFlight === flight) this.networkFlight = null;
    });
    this.networkFlight = flight;
    return flight;
  }

  private async enableAllConsole(sessions: (string | undefined)[]): Promise<void> {
    this.liveSince = Date.now();
    this.replayCounts = new Map();
    this.replaying += 1;
    try {
      await Promise.all(sessions.map((sessionId) => this.enableConsole(sessionId)));
    } finally {
      this.replaying -= 1;
    }
    while (this.enriching.size) await Promise.all([...this.enriching]);
    if (this.consoleState === "enabling") this.consoleState = "on";
  }

  private async enableAllNetwork(sessions: (string | undefined)[]): Promise<void> {
    const results = await Promise.allSettled(sessions.map((sessionId) => this.send("Network.enable", NETWORK_ENABLE_PARAMS, sessionId)));
    const mainFailure = results.find((result, index) => sessions[index] === undefined && result.status === "rejected");
    if (!mainFailure) {
      if (this.networkState === "enabling") this.networkState = "on";
      return;
    }
    if (this.networkState === "enabling") this.networkState = "off";
    await Promise.all(sessions.map((sessionId, index) => (results[index].status === "fulfilled" && sessionId !== undefined ? this.send("Network.disable", {}, sessionId).catch(() => undefined) : undefined)));
    throw (mainFailure as PromiseRejectedResult).reason;
  }

  requestMark(): number {
    return this.requestCount;
  }

  documentMark(loaderId: string | null): number {
    const request = loaderId ? this.documents.get(loaderId) : undefined;
    let first = request;
    while (first?.redirectedFrom()) first = first.redirectedFrom()!;
    return first ? first._seq - 1 : 0;
  }

  busySince(mark: number): number {
    let busy = 0;
    for (const request of this.inflight.values()) if (request._seq > mark) busy += 1;
    return busy;
  }

  async documentResponse(loaderId: string): Promise<Response | null> {
    const request = this.documents.get(loaderId);
    return request ? request.response() : null;
  }

  attachSession(sessionId: string | undefined): void {
    if (this.networkOn) void this.send("Network.enable", NETWORK_ENABLE_PARAMS, sessionId).catch(() => undefined);
    if (this.consoleOn) this.trackReplay(this.enableConsole(sessionId));
  }

  detachSession(sessionId: string): void {
    for (const key of this.ownContexts) if (key.startsWith(`${sessionId}:`)) this.ownContexts.delete(key);
    const prefix = `${sessionId}|`;
    for (const [key, request] of Array.from(this.inflight)) {
      if (request.sessionId !== sessionId) continue;
      this.forget(key);
      if (request._fail("net::ERR_ABORTED")) this.emit("requestfailed", request);
    }
    for (const [key, socket] of Array.from(this.sockets)) {
      if (!key.startsWith(prefix)) continue;
      this.sockets.delete(key);
      socket._emit("close", undefined);
    }
    for (const map of [this.pendingRequestExtra, this.pendingResponseExtra, this.skipped] as Map<string, unknown>[]) for (const key of Array.from(map.keys())) if (key.startsWith(prefix)) map.delete(key);
  }

  handle(method: string, params: Params, sessionId: string | undefined): boolean {
    if (method.startsWith("Network.") && !this.networkOn) return false;
    if (CONSOLE_METHODS.has(method) && !this.consoleOn) return false;
    switch (method) {
      case "Runtime.executionContextCreated":
        if (params.context?.name === "__apart") this.ownContexts.add(`${sessionId ?? ""}:${params.context.id}`);
        return true;
      case "Runtime.executionContextDestroyed":
        this.ownContexts.delete(`${sessionId ?? ""}:${params.executionContextId}`);
        return true;
      case "Runtime.executionContextsCleared":
        for (const key of this.ownContexts) if (key.startsWith(`${sessionId ?? ""}:`)) this.ownContexts.delete(key);
        return true;
      case "Runtime.consoleAPICalled":
        this.onConsole(params, sessionId);
        return true;
      case "Runtime.exceptionThrown":
        this.onException(params, sessionId);
        return true;
      case "Log.entryAdded":
        this.onLogEntry(params, sessionId);
        return true;
      case "Network.requestWillBeSent":
        this.onRequest(params, sessionId);
        return true;
      case "Network.requestWillBeSentExtraInfo":
        this.onRequestExtra(params, sessionId);
        return true;
      case "Network.responseReceived":
        this.onResponse(params, sessionId);
        return true;
      case "Network.responseReceivedExtraInfo":
        this.onResponseExtra(params, sessionId);
        return true;
      case "Network.requestServedFromCache":
        this.inflight.get(this.key(params, sessionId))?._markCached();
        return true;
      case "Network.loadingFinished":
        this.onFinished(params, sessionId);
        return true;
      case "Network.loadingFailed":
        this.onFailed(params, sessionId);
        return true;
      case "Network.webSocketCreated":
        this.onSocketCreated(params, sessionId);
        return true;
      case "Network.webSocketFrameSent":
      case "Network.webSocketFrameReceived":
        this.sockets.get(this.key(params, sessionId))?._emit(method === "Network.webSocketFrameSent" ? "framesent" : "framereceived", this.frame(params.response));
        return true;
      case "Network.webSocketFrameError":
        this.sockets.get(this.key(params, sessionId))?._emit("socketerror", String(params.errorMessage ?? ""));
        return true;
      case "Network.webSocketClosed": {
        const key = this.key(params, sessionId);
        this.sockets.get(key)?._emit("close", undefined);
        this.sockets.delete(key);
        return true;
      }
    }
    return false;
  }

  private trackReplay(replay: Promise<void>): void {
    this.replaying += 1;
    const tracked = replay.catch(() => undefined).finally(() => {
      this.replaying -= 1;
      this.enriching.delete(tracked);
    });
    this.enriching.add(tracked);
  }

  private async enableConsole(sessionId: string | undefined): Promise<void> {
    await Promise.all([this.send("Runtime.enable", {}, sessionId).catch(() => undefined), this.send("Log.enable", {}, sessionId).catch(() => undefined)]);
  }

  private async disableConsole(sessionId: string | undefined): Promise<void> {
    await Promise.all([this.send("Runtime.disable", {}, sessionId).catch(() => undefined), this.send("Log.disable", {}, sessionId).catch(() => undefined)]);
  }

  private key(params: Params, sessionId: string | undefined): string {
    return `${sessionId ?? ""}|${String(params.requestId)}`;
  }

  private remember(message: ConsoleMessage | null, error: Error | null, key: string, timestamp: number): { added: boolean; live: boolean } {
    const live = timestamp >= this.liveSince;
    const known = this.counts.get(key) ?? 0;
    if (!live) {
      const occurrence = (this.replayCounts.get(key) ?? 0) + 1;
      this.replayCounts.set(key, occurrence);
      if (occurrence <= known) return { added: false, live: false };
    }
    this.counts.set(key, known + 1);
    if (message) {
      pushBounded(this.messages, message, MAX_BUFFERED);
      if (live) this.emit("console", message);
    }
    if (error) {
      pushBounded(this.errors, error, MAX_BUFFERED);
      if (live) this.emit("pageerror", error);
    }
    return { added: true, live };
  }

  private onConsole(params: Params, sessionId: string | undefined): void {
    if (this.ownContexts.has(`${sessionId ?? ""}:${params.executionContextId}`)) return;
    const args: RemoteObject[] = Array.isArray(params.args) ? params.args : [];
    const timestamp = Number(params.timestamp ?? Date.now());
    const message = new ConsoleMessage(String(params.type ?? "log"), formatConsole(args), args.map(plainValue), locationFrom(params.stackTrace?.callFrames), "console", timestamp);
    const { added, live } = this.remember(message, null, `c|${sessionId ?? ""}|${params.executionContextId}|${params.timestamp}|${params.type}|${message.text().slice(0, 200)}`, timestamp);
    if (added && !live && args.some((arg) => arg.objectId && !arg.preview)) {
      const enriching = this.enrich(message, args, sessionId).catch(() => undefined);
      if (this.replaying) {
        const tracked = enriching.finally(() => this.enriching.delete(tracked));
        this.enriching.add(tracked);
      }
    }
  }

  private async enrich(message: ConsoleMessage, args: RemoteObject[], sessionId: string | undefined): Promise<void> {
    const filled = await Promise.all(args.map(async (arg) => {
      if (!arg.objectId || arg.preview) return arg;
      const reply = await this.send<{ result?: { name: string; enumerable?: boolean; value?: RemoteObject }[] }>("Runtime.getProperties", { objectId: arg.objectId, ownProperties: true, generatePreview: true }, sessionId).catch(() => null);
      const properties = (Array.isArray(reply?.result) ? reply.result : []).filter((entry) => entry.enumerable && entry.value).map((entry) => {
        const value = entry.value as RemoteObject;
        return { name: entry.name, type: value.type, subtype: value.subtype, value: "value" in value ? String(value.value) : value.unserializableValue ?? value.description, valuePreview: value.preview };
      });
      return { ...arg, preview: { type: arg.type, subtype: arg.subtype, description: arg.description, properties } };
    }));
    message._refresh(filled);
  }

  private onException(params: Params, sessionId: string | undefined): void {
    const details: Params = params.exceptionDetails ?? {};
    if (this.ownContexts.has(`${sessionId ?? ""}:${details.executionContextId}`)) return;
    this.remember(null, pageError(details), `e|${sessionId ?? ""}|${details.exceptionId}|${params.timestamp}`, Number(params.timestamp ?? Date.now()));
  }

  private onLogEntry(params: Params, sessionId: string | undefined): void {
    const entry: Params = params.entry ?? {};
    const message = new ConsoleMessage(LOG_LEVELS[entry.level] ?? "log", String(entry.text ?? ""), [String(entry.text ?? "")], locationFrom(entry.stackTrace?.callFrames, { url: entry.url, lineNumber: entry.lineNumber }), String(entry.source ?? "other"), Number(entry.timestamp ?? Date.now()));
    this.remember(message, null, `l|${sessionId ?? ""}|${entry.timestamp}|${entry.source}|${message.text().slice(0, 200)}`, message.timestamp());
  }

  private onRequest(params: Params, sessionId: string | undefined): void {
    const key = this.key(params, sessionId);
    if (params.type === "Preflight" || String(params.request?.url ?? "").startsWith("data:")) {
      this.skipped.set(key, true);
      this.pendingRequestExtra.delete(key);
      this.pendingResponseExtra.delete(key);
      return;
    }
    const previous = this.inflight.get(key) ?? null;
    this.skipped.delete(key);
    if (previous && !params.redirectResponse) previous._fail("net::ERR_ABORTED");
    if (previous && params.redirectResponse) {
      if (previous._canRespond()) {
        const redirect = new Response(params.redirectResponse, previous, this.send, true, Boolean(params.redirectHasExtraInfo));
        this.takeResponseExtra(key, redirect);
        previous._respond(redirect);
        this.emit("response", redirect);
      }
      if (previous._finish(Number(params.timestamp ?? 0))) this.emit("requestfinished", previous);
    }
    const request = new Request(params, sessionId, previous && params.redirectResponse ? previous : null);
    const extra = this.takeQueued(this.pendingRequestExtra, key, (headers) => pathOf(headers) === null || pathOf(headers) === requestPath(request));
    if (extra) request._setExtra(extra);
    request._seq = ++this.requestCount;
    if (sessionId === undefined && request.isNavigationRequest()) {
      this.documents.set(String(params.loaderId), request);
    }
    this.inflight.set(key, request);
    this.emit("request", request);
  }

  private chain(key: string): Request[] {
    const hops: Request[] = [];
    for (let hop = this.inflight.get(key) ?? this.recent.get(key) ?? null; hop; hop = hop.redirectedFrom()) hops.unshift(hop);
    return hops;
  }

  private onRequestExtra(params: Params, sessionId: string | undefined): void {
    const key = this.key(params, sessionId);
    if (this.skipped.has(key)) return;
    const headers: Record<string, unknown> = params.headers ?? {};
    const wirePath = pathOf(headers);
    const request = this.chain(key).find((hop) => !hop._hasExtra() && (hop._response()?._expectsExtra() ?? true) && (wirePath === null || wirePath === requestPath(hop)));
    if (request) request._setExtra(headers);
    else if (!this.recent.has(key)) this.queue(this.pendingRequestExtra, key, headers);
  }

  private onResponse(params: Params, sessionId: string | undefined): void {
    const key = this.key(params, sessionId);
    const request = this.inflight.get(key);
    if (!request || !request._canRespond()) return;
    const response = new Response(params.response ?? {}, request, this.send, false, Boolean(params.hasExtraInfo));
    this.takeResponseExtra(key, response);
    request._respond(response);
    this.emit("response", response);
  }

  private onResponseExtra(params: Params, sessionId: string | undefined): void {
    const key = this.key(params, sessionId);
    if (this.skipped.has(key)) return;
    const hops = this.chain(key);
    const waiting = hops.map((hop) => hop._response()).filter((hop): hop is Response => Boolean(hop && hop._expectsExtra() && !hop._hasExtra()));
    const status = typeof params.statusCode === "number" ? params.statusCode : null;
    const matching = waiting.find((hop) => status === null || hop.status() === status);
    const moreToCome = hops.length > 0 && !hops[hops.length - 1]._response();
    const response = matching ?? (moreToCome ? undefined : waiting[0]);
    if (response) response._setExtra(params);
    else if (!this.recent.has(key)) this.queue(this.pendingResponseExtra, key, params);
  }

  private takeResponseExtra(key: string, response: Response): void {
    if (!response._expectsExtra()) return;
    const extra = this.takeQueued(this.pendingResponseExtra, key, (queued) => typeof queued.statusCode !== "number" || queued.statusCode === response.status())
      ?? (response._isRedirect() ? undefined : this.takeQueued(this.pendingResponseExtra, key, () => true));
    if (extra) response._setExtra(extra);
  }

  private takeQueued<T>(map: Map<string, T[]>, key: string, fits: (value: T) => boolean): T | undefined {
    const list = map.get(key);
    const index = list?.findIndex(fits) ?? -1;
    if (!list || index < 0) return undefined;
    return list.splice(index, 1)[0];
  }

  private onFinished(params: Params, sessionId: string | undefined): void {
    const key = this.key(params, sessionId);
    const request = this.inflight.get(key);
    if (!request) return;
    this.forget(key);
    if (request._finish(Number(params.timestamp ?? 0))) this.emit("requestfinished", request);
  }

  private onFailed(params: Params, sessionId: string | undefined): void {
    const key = this.key(params, sessionId);
    const request = this.inflight.get(key);
    if (!request) return;
    this.forget(key);
    if (request._fail(String(params.errorText || (params.canceled ? "net::ERR_ABORTED" : "net::ERR_FAILED")))) this.emit("requestfailed", request);
  }

  private forget(key: string): void {
    const request = this.inflight.get(key);
    if (request) {
      this.recent.set(key, request);
    }
    this.inflight.delete(key);
    this.pendingRequestExtra.delete(key);
    this.pendingResponseExtra.delete(key);
  }

  private queue<T>(map: Map<string, T[]>, key: string, value: T): void {
    const list = map.get(key) ?? [];
    pushBounded(list, value, MAX_QUEUED_EXTRAS);
    map.set(key, list);
  }

  private onSocketCreated(params: Params, sessionId: string | undefined): void {
    const socket = new WebSocket(String(params.url ?? ""), this.log);
    const key = this.key(params, sessionId);
    this.sockets.get(key)?._emit("close", undefined);
    this.sockets.set(key, socket);
    this.emit("websocket", socket);
  }

  private frame(response: Params | undefined): { opcode: number; payload: string | Buffer } {
    const opcode = Number(response?.opcode ?? 1);
    const data = String(response?.payloadData ?? "");
    return { opcode, payload: opcode === 2 ? Buffer.from(data, "base64") : data };
  }
}

import { HEADLESS, isExtensionBrowserName } from "../shared/browsers";
import { DEFAULT_PORT, type RunBrowser } from "../shared/protocol";
import { bindStatusActions, browserLabel, connectionState, createSetting, errorText, escapeHtml, icon, onStateChange, readState, renderStatusCard, setBusy, type ExtensionState } from "./ui/common";
import { bindNativeSetting } from "./ui/native-setting";
import { bindSiteSettings } from "./ui/site-settings";

const statusRoot = document.getElementById("status") as HTMLElement;
const form = document.getElementById("port-form") as HTMLFormElement;
const portInput = document.getElementById("port") as HTMLInputElement;
const saveButton = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
const portMessage = document.getElementById("port-message") as HTMLParagraphElement;
const clearRow = document.getElementById("clear-row") as HTMLDivElement;
const browserChoices = document.getElementById("browser-choices") as HTMLFieldSetElement;
const browserMessage = document.getElementById("browser-message") as HTMLParagraphElement;
const browserList = document.getElementById("browser-list") as HTMLDivElement;
const nameForm = document.getElementById("name-form") as HTMLFormElement;
const nameInput = document.getElementById("browser-name") as HTMLInputElement;
const nameMessage = document.getElementById("name-message") as HTMLParagraphElement;
const tabsChoices = document.getElementById("tabs-choices") as HTMLFieldSetElement;
const tabsMessage = document.getElementById("tabs-message") as HTMLParagraphElement;
const keepTabsInput = tabsChoices.querySelector<HTMLInputElement>("input[name=keep-tabs]")!;
const overlayChoices = document.getElementById("overlay-choices") as HTMLFieldSetElement;
const overlayMessage = document.getElementById("overlay-message") as HTMLParagraphElement;
const overlayInput = overlayChoices.querySelector<HTMLInputElement>("input[name=overlay]")!;

let portLoaded = false;
let portDirty = false;
let pendingBrowser: RunBrowser | null = null;
let shownChoices = "";
let nameLoaded = false;
let pendingName: string | null = null;
let nameSavedAt = 0;
let lastState: ExtensionState | null = null;

const NOT_CONNECTED = "Could not save: apart is not connected. Check the connection above and try again.";

function savedLabel(browser: RunBrowser): string {
  return browser === HEADLESS ? "headless Chrome" : browserLabel(browser);
}

function isLive(state: ExtensionState): boolean {
  const kind = connectionState(state);
  return kind === "connected" || kind === "running";
}

function choiceDescription(name: string, state: ExtensionState): string {
  if (name === HEADLESS) return "A hidden Chrome apart starts itself, signed out. Its runs still show in Activity.";
  if (!(state.browsers ?? []).includes(name) && !(state.families ?? []).includes(name)) return "Not connected right now. Runs wait for it, then fail if it does not connect.";
  if (name === state.browser) return "This browser. Signed in as you, in the pink apart group, so you can watch it work.";
  return "Signed in as you, in that browser.";
}

function renderBrowserChoices(state: ExtensionState): void {
  const names = Array.from(new Set([...(state.browsers ?? []), ...(state.defaultBrowser ? [state.defaultBrowser] : []), HEADLESS]));
  const key = JSON.stringify([names, state.browser, state.browsers, state.families]);
  if (key !== shownChoices) {
    shownChoices = key;
    browserList.innerHTML = names.map((name) => `<label class="choice"><input type="radio" name="browser" value="${escapeHtml(name)}"><span><strong>${escapeHtml(browserLabel(name))}</strong><span>${escapeHtml(choiceDescription(name, state))}</span><code>--browser ${escapeHtml(name)}</code></span></label>`).join("");
  }
}

const nameSetting = createSetting({
  message: nameMessage,
  field: nameInput,
  button: nameForm.querySelector<HTMLButtonElement>("button[type=submit]")!,
  confirmMs: 10000,
  timeoutText: "apart did not confirm the new name. Check the connection above, then try again.",
  onTimeout: () => {
    pendingName = null;
  },
});

function savedNameText(browser: string): string {
  return `Saved. Scripts reach this browser with --browser ${browser}.`;
}

function renderName(state: ExtensionState): void {
  if (!nameLoaded) {
    nameInput.value = state.browserName ?? "";
    nameLoaded = true;
  }
  nameInput.placeholder = !state.browserName && state.browser ? `automatic: ${state.browser}` : "automatic";
  if (nameSetting.phase() !== "confirming" || pendingName === null) return;
  const reconnected = (state.status?.at ?? 0) > nameSavedAt && connectionState(state) !== "disconnected";
  if (!reconnected || !state.browser) return;
  if (!pendingName || state.browser === pendingName) {
    nameSetting.ok(savedNameText(state.browser));
  } else {
    nameInput.value = state.browser;
    nameSetting.ok(`Saved, but apart named this browser ${state.browser} instead of ${pendingName}. ${savedNameText(state.browser)}`);
  }
  pendingName = null;
}

nameForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (nameSetting.busy()) return;
  const value = nameInput.value.trim().toLowerCase();
  if (value && !isExtensionBrowserName(value)) {
    nameSetting.invalid(value === HEADLESS ? "headless is taken by apart's own browser. Choose another name." : "Use up to 32 lowercase letters, digits and hyphens, starting with a letter or digit.");
    return;
  }
  nameInput.value = value;
  if (lastState && value === (lastState.browserName ?? "")) {
    pendingName = null;
    nameSetting.ok(lastState.browser ? savedNameText(lastState.browser) : "Saved. It is already set to this name.");
    return;
  }
  pendingName = value;
  nameSavedAt = Date.now();
  nameSetting.confirming("Saving and reconnecting…");
  try {
    if (value) await chrome.storage.local.set({ browserName: value });
    else await chrome.storage.local.remove("browserName");
  } catch (error) {
    pendingName = null;
    nameSetting.error(errorText("Could not save", error));
  }
});

interface ToggleSetting {
  choices: HTMLFieldSetElement;
  input: HTMLInputElement;
  message: HTMLParagraphElement;
  read: (state: ExtensionState) => boolean | null;
  send: (value: boolean) => Record<string, unknown>;
  saved: (value: boolean) => string;
  command: string;
}

function bindToggle(config: ToggleSetting): (state: ExtensionState) => void {
  let pending: boolean | null = null;
  const { choices, input } = config;
  const setting = createSetting({
    message: config.message,
    timeoutText: `apart did not confirm the change. Try again, or run ${config.command} in your terminal.`,
    onTimeout: () => {
      pending = null;
      void render();
    },
  });
  const fail = (text: string) => {
    pending = null;
    setting.error(text);
    void render();
  };
  input.addEventListener("change", async () => {
    const value = input.checked;
    pending = value;
    setting.saving();
    try {
      const response = await chrome.runtime.sendMessage(config.send(value));
      if (!response?.ok) {
        fail(NOT_CONNECTED);
        return;
      }
      setting.confirming();
    } catch (error) {
      fail(errorText("Could not save", error));
    }
  });
  return (state) => {
    const live = isLive(state);
    const current = config.read(state);
    if (setting.phase() === "confirming" && pending !== null && current === pending) {
      setting.ok(config.saved(pending));
      pending = null;
    }
    if (setting.busy()) return;
    choices.disabled = !live || current === null;
    input.checked = current === true;
    if (!live) setting.rest(`Connect apart to change this here, or run ${config.command} in your terminal.`);
    else if (current === null) setting.rest("This apart version cannot change it from here. Update apart, then run apart daemon restart.");
    else setting.rest("");
  };
}

const renderTabs = bindToggle({
  choices: tabsChoices,
  input: keepTabsInput,
  message: tabsMessage,
  read: (state) => state.keepTabs,
  send: (keep) => ({ type: "apart:set-keep-tabs", keep }),
  saved: (keep) => (keep ? "Saved. Tabs stay open when a script ends." : "Saved. Tabs close when a script ends."),
  command: "apart config keep-tabs on|off",
});

const renderOverlay = bindToggle({
  choices: overlayChoices,
  input: overlayInput,
  message: overlayMessage,
  read: (state) => state.overlay,
  send: (show) => ({ type: "apart:set-overlay", show }),
  saved: (show) => (show ? "Saved. From the next run, apart shows when it is working." : "Saved. From the next run, apart works without the glow, cursor or Take over button."),
  command: "apart config overlay on|off",
});

const browserSetting = createSetting({
  message: browserMessage,
  timeoutText: "apart did not confirm the change. Try again, or run apart config default-browser in your terminal.",
  onTimeout: () => {
    pendingBrowser = null;
    void render();
  },
});

function renderBrowser(state: ExtensionState): void {
  const live = isLive(state);
  if (browserSetting.phase() === "confirming" && pendingBrowser && state.defaultBrowser === pendingBrowser) {
    browserSetting.ok(`Saved. Runs now use ${savedLabel(pendingBrowser)} unless they ask for another browser.`);
    pendingBrowser = null;
  }
  if (browserSetting.busy()) return;
  renderBrowserChoices(state);
  browserChoices.disabled = !live || state.defaultBrowser === null;
  browserChoices.querySelectorAll<HTMLInputElement>("input[name=browser]").forEach((input) => {
    input.checked = input.value === state.defaultBrowser;
  });
  if (!live) browserSetting.rest("Connect apart to change this here, or run apart config default-browser <name> in your terminal.");
  else if (state.defaultBrowser === null) browserSetting.rest("This apart version cannot change it from here. Update apart, then run apart daemon restart.");
  else browserSetting.rest("");
}

browserChoices.addEventListener("change", async (event) => {
  const browser = (event.target as HTMLInputElement).value as RunBrowser;
  pendingBrowser = browser;
  browserSetting.saving();
  const fail = (text: string) => {
    pendingBrowser = null;
    browserSetting.error(text);
    void render();
  };
  try {
    const response = await chrome.runtime.sendMessage({ type: "apart:set-default-browser", browser });
    if (!response?.ok) {
      fail(NOT_CONNECTED);
      return;
    }
    browserSetting.confirming();
  } catch (error) {
    fail(errorText("Could not save", error));
  }
});

type ClearPhase = "idle" | "confirming" | "clearing" | "error";

let clearPhase: ClearPhase = "idle";
let clearNote = "";
let clearCount = 0;

function paintClearRow(): void {
  if (clearPhase === "confirming" || clearPhase === "clearing") {
    const working = clearPhase === "clearing";
    clearRow.innerHTML = `<span class="message" role="alert">${working ? "Deleting…" : `Delete ${clearCount} saved run${clearCount === 1 ? "" : "s"}? This cannot be undone.`}</span>
      <button class="button danger" type="button" id="clear-confirm"${working ? ' disabled aria-busy="true"' : ""}>Delete</button>
      <button class="button" type="button" id="clear-cancel"${working ? " disabled" : ""}>Cancel</button>`;
    return;
  }
  clearRow.innerHTML = `<button class="button danger" type="button" id="clear">${icon("trash")}<span>Clear activity history</span></button><span class="message" id="clear-message" role="alert"></span>`;
  refreshClearRow();
}

function refreshClearRow(): void {
  if (clearPhase !== "idle" && clearPhase !== "error") return;
  const runs = lastState?.runs.length ?? 0;
  const button = clearRow.querySelector<HTMLButtonElement>("#clear");
  if (button) button.disabled = runs === 0;
  const message = clearRow.querySelector<HTMLElement>("#clear-message");
  if (!message) return;
  message.className = clearPhase === "error" ? "message error" : "message";
  message.textContent = clearNote || (runs === 0 ? "No history yet." : `${runs} run${runs === 1 ? "" : "s"} saved.`);
}

function setClearPhase(next: ClearPhase, note = ""): void {
  clearPhase = next;
  clearNote = note;
  paintClearRow();
}

clearRow.addEventListener("click", async (event) => {
  const button = (event.target as HTMLElement).closest("button");
  if (!button || button.disabled) return;
  if (button.id === "clear") {
    try {
      const { runs } = await chrome.storage.local.get("runs");
      clearCount = Array.isArray(runs) ? runs.length : 0;
      setClearPhase("confirming");
      clearRow.querySelector<HTMLButtonElement>("#clear-cancel")?.focus();
    } catch (error) {
      setClearPhase("error", errorText("Could not read the history", error));
    }
  } else if (button.id === "clear-cancel") {
    setClearPhase("idle");
    clearRow.querySelector<HTMLButtonElement>("#clear")?.focus();
  } else if (button.id === "clear-confirm") {
    setClearPhase("clearing");
    try {
      await chrome.storage.local.set({ runs: [], historyClearedAt: Date.now() });
      setClearPhase("idle", "History cleared.");
    } catch (error) {
      setClearPhase("error", errorText("Could not clear the history", error));
    }
    clearRow.querySelector<HTMLButtonElement>("#clear")?.focus();
  }
});

const portSetting = createSetting({
  message: portMessage,
  field: portInput,
  button: saveButton,
  timeoutText: "",
});

async function render(): Promise<void> {
  try {
    const state = await readState();
    lastState = state;
    renderStatusCard(statusRoot, state);
    renderBrowser(state);
    renderTabs(state);
    renderOverlay(state);
    renderName(state);
    if (!portLoaded) {
      if (!portDirty) portInput.value = String(state.port ?? DEFAULT_PORT);
      portInput.disabled = false;
      setBusy(saveButton, false);
      portLoaded = true;
    }
    refreshClearRow();
  } catch (error) {
    statusRoot.innerHTML = `<div class="notice error"><strong>Could not read apart's data</strong>${escapeHtml(error instanceof Error ? error.message : String(error))}<div class="status-actions"><button class="button" type="button" data-retry>${icon("refresh")}<span>Try again</span></button></div></div>`;
    if (!portLoaded) {
      if (!portInput.value) portInput.value = String(DEFAULT_PORT);
      portInput.disabled = false;
      setBusy(saveButton, false);
    }
  }
}

statusRoot.addEventListener("click", (event) => {
  if ((event.target as HTMLElement).closest("[data-retry]")) void render();
});

portInput.addEventListener("input", () => {
  portDirty = true;
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (portSetting.busy()) return;
  const raw = portInput.value.trim();
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1024 || port > 65535) {
    portSetting.invalid("Enter a whole number between 1024 and 65535.");
    return;
  }
  portSetting.saving();
  try {
    await chrome.storage.local.set({ port });
    portSetting.ok(port === DEFAULT_PORT
      ? "Saved. apart uses its usual port."
      : `Saved. Start the daemon on the same port: apart daemon restart --port ${port}`);
  } catch (error) {
    portSetting.error(errorText("Could not save", error));
  }
});

paintClearRow();
bindSiteSettings();
bindNativeSetting();
bindStatusActions(statusRoot);
onStateChange(() => void render());
void render();

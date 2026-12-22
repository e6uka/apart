export const NATIVE_HOST = "io.github.e6uka.apart";
export const HOST_CHUNK_CHARS = 150_000;
export const EXTENSION_CHUNK_CHARS = 8_000_000;

export type NativeFrame = { d: string; more?: true } | { s: "waiting" | "up" } | { s: "down"; code?: number; reason?: string };

export function* frames(text: string, size: number): Generator<{ d: string; more?: true }> {
  let start = 0;
  while (text.length - start > size) {
    let end = start + size;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    yield { d: text.slice(start, end), more: true };
    start = end;
  }
  yield { d: text.slice(start) };
}

export class FrameJoiner {
  private parts: string[] = [];

  push(frame: { d: string; more?: true }): string | null {
    this.parts.push(frame.d);
    if (frame.more) return null;
    const text = this.parts.join("");
    this.parts = [];
    return text;
  }
}

export class LineSplitter {
  private parts: string[] = [];

  push(chunk: string): string[] {
    const pieces = chunk.split("\n");
    if (pieces.length === 1) {
      this.parts.push(chunk);
      return [];
    }
    const lines = [this.parts.join("") + pieces[0], ...pieces.slice(1, -1)];
    this.parts = [pieces[pieces.length - 1]];
    return lines.filter((line) => line.trim());
  }
}

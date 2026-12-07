import { closesFence, readFence } from "../transcript/fences";

const MAX_INLINE_LINES = 10;
const MAX_INLINE_CHARS = 1000;
const PREVIEW_LINES = 3;
const PREVIEW_LINE_CHARS = 160;

function* lines(text: string) {
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    yield text.slice(start, end);
    start = end + 1;
  }
  yield text.slice(start);
}

function isWholeFence(text: string): boolean {
  let fence: ReturnType<typeof readFence>;
  let closed = false;
  for (const line of lines(text)) {
    if (closed) {
      if (line.trim()) return false;
    } else if (fence) {
      closed = closesFence(line, fence);
    } else if (line.trim()) {
      fence = readFence(line);
      if (!fence) return false;
    }
  }
  return closed;
}

function hasOpenFence(text: string): boolean {
  let fence: ReturnType<typeof readFence>;
  for (const line of lines(text)) {
    if (!fence) fence = readFence(line);
    else if (closesFence(line, fence)) fence = undefined;
  }
  return fence !== undefined;
}

/** Returns clipboard text only when it belongs in a card rather than at the caret. */
export function foldedPaste(raw: string, draft: string, caret: number): string | undefined {
  const text = raw.replace(/\r\n?/g, "\n");
  if (text.length <= MAX_INLINE_CHARS) {
    let remaining = MAX_INLINE_LINES;
    for (let at = text.indexOf("\n"); at !== -1 && remaining; at = text.indexOf("\n", at + 1)) remaining--;
    if (remaining) return undefined;
  }
  if (isWholeFence(text) || hasOpenFence(draft.slice(0, caret))) return undefined;
  return text;
}

/** Bound the collapsed preview even when the clipboard contains a single enormous log line. */
export function pastePreview(text: string): { preview: string; moreLines: number } {
  const shown: string[] = [];
  let lineCount = 0;
  let start = 0;
  do {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    if (lineCount < PREVIEW_LINES) {
      const limit = Math.min(end, start + PREVIEW_LINE_CHARS);
      shown.push(text.slice(start, limit) + (limit < end ? "…" : ""));
    }
    lineCount++;
    start = end + 1;
  } while (start <= text.length);
  return { preview: shown.join("\n"), moreLines: Math.max(0, lineCount - PREVIEW_LINES) };
}

function fencePaste(text: string): string {
  let length = 3;
  for (const [run] of text.matchAll(/`{3,}/g)) length = Math.max(length, run.length + 1);
  const fence = "`".repeat(length);
  return `${fence}\n${text}\n${fence}`;
}

export function composePasteMessage(mentionPrefix: string, draft: string, pastes: readonly string[]): string {
  const refs = mentionPrefix.trim();
  let prompt = `${mentionPrefix}${draft}`.trim();
  if (refs) {
    const newline = draft.indexOf("\n");
    if (readFence(newline === -1 ? draft : draft.slice(0, newline))) prompt = `${refs}\n\n${draft}`;
  }
  if (!pastes.length) return prompt;
  const blocks = pastes.map(fencePaste).join("\n\n");
  // An unfinished fence in the typed prompt must not swallow the attached blocks.
  if (hasOpenFence(prompt)) {
    return `${refs ? `${refs}\n\n` : ""}${blocks}\n\n${draft}`;
  }
  return prompt ? `${prompt}\n\n${blocks}` : blocks;
}

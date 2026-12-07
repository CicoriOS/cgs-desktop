import { expect, test } from "vitest";
// @ts-expect-error The Electron main-process module is JavaScript without declarations.
import { sanitizeTabPayload as sanitize } from "../../desktop/tab-windows.mjs";
import type { TabWindowPayload } from "../../src/desktop/protocol";
import { composePasteMessage, foldedPaste, pastePreview } from "../../src/ui/composer/paste";
import { AppRuntime } from "../../src/ui/tabs/runtime";
import { fakeHost, fakeTransport } from "../core/fake";

const sanitizeTabPayload: (value: unknown) => TabWindowPayload | undefined = sanitize;

const LOG = Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join("\n");

test("the paste thresholds are strict and clipboard line endings become LF", () => {
  expect(foldedPaste("a".repeat(1000), "", 0)).toBeUndefined();
  expect(foldedPaste("a".repeat(1001), "", 0)).toBe("a".repeat(1001));
  expect(foldedPaste("x\r\n".repeat(9) + "x", "", 0)).toBeUndefined();
  expect(foldedPaste(LOG.replaceAll("\n", "\r\n"), "", 0)).toBe(LOG);
  expect(foldedPaste(LOG.replaceAll("\n", "\r"), "", 0)).toBe(LOG);
});

test("complete pasted fences and pastes inside an open draft fence stay inline", () => {
  expect(foldedPaste(`\n\`\`\`txt\n${LOG}\n\`\`\`\n`, "", 0)).toBeUndefined();
  expect(foldedPaste(`~~~~log\n~~~\n${LOG}\n~~~~`, "", 0)).toBeUndefined();
  expect(foldedPaste(`\`\`\`\n${LOG}\n\`\`\`\nother text`, "", 0)).toBe(`\`\`\`\n${LOG}\n\`\`\`\nother text`);
  const draft = "start\n~~~~txt\ncontent\n~~~\n~~~~\n";
  expect(foldedPaste(LOG, draft, draft.indexOf("content"))).toBeUndefined();
  expect(foldedPaste(LOG, draft, draft.lastIndexOf("~~~~"))).toBeUndefined();
  expect(foldedPaste(LOG, draft, draft.length)).toBe(LOG);
});

test("collapsed previews show three lines and bound single-line logs", () => {
  expect(pastePreview(LOG)).toEqual({ preview: "line 1\nline 2\nline 3", moreLines: 8 });
  expect(pastePreview("x".repeat(1001))).toEqual({ preview: "x".repeat(160) + "…", moreLines: 0 });
});

test("sending keeps the prompt and references and fences each paste independently", () => {
  const pasted = "  keep indentation\n```\n````\n<img onerror=alert(1)>\n";
  expect(composePasteMessage('@"with spaces.txt" ', "Inspect these", [pasted, LOG])).toBe(
    `@"with spaces.txt" Inspect these\n\n\`\`\`\`\`\n${pasted}\n\`\`\`\`\`\n\n\`\`\`\n${LOG}\n\`\`\``,
  );
  expect(composePasteMessage("", "", [LOG])).toBe(`\`\`\`\n${LOG}\n\`\`\``);
  expect(composePasteMessage("", "draft\n```\nunfinished", [LOG])).toBe(`\`\`\`\n${LOG}\n\`\`\`\n\ndraft\n\`\`\`\nunfinished`);
  expect(composePasteMessage("@a ", "~~~\ncode\n~~~", [LOG])).toBe(`@a\n\n~~~\ncode\n~~~\n\n\`\`\`\n${LOG}\n\`\`\``);
});

test("paste cards stay with their tab across selection, tear-off and merge", () => {
  const runtimeOptions = { connect: () => fakeTransport().transport, host: fakeHost };
  const main = new AppRuntime(runtimeOptions);
  const torn = new AppRuntime({ ...runtimeOptions, tabWindow: true });
  const long = "  " + "x".repeat(205_000) + "\n";
  try {
    const original = main.create({ cwd: "/w", mode: "new" });
    original.draft.set("pastes", [LOG, long]);
    const snapshot = original.draft.snapshot();
    snapshot.pastes.pop();
    expect(original.draft.state.pastes).toHaveLength(2);

    const other = main.create({ cwd: "/w", mode: "new" });
    expect(other.draft.state.pastes).toEqual([]);
    main.activate(original.id);
    expect(main.active?.draft.state.pastes).toEqual([LOG, long]);

    const payload = sanitizeTabPayload(original.payload());
    expect(payload?.draft?.pastes).toEqual([LOG, long]);
    main.detachTab(original.id);
    torn.start(payload);
    expect(torn.active?.draft.state.pastes).toEqual([LOG, long]);

    const transferred = torn.active!.payload();
    torn.detachTab(original.id);
    main.receive(sanitizeTabPayload(transferred)!);
    expect(main.activeId).toBe(original.id);
    expect(main.active?.draft.state.pastes).toEqual([LOG, long]);
  } finally {
    main.dispose();
    torn.dispose();
  }
});

test("window transfer discards malformed card entries and accepts drafts created before cards", () => {
  const tab = { tabId: "tab", cwd: "/w" };
  expect(sanitizeTabPayload({ ...tab, draft: { pastes: [0, {}, "", "  valid\n"] } })?.draft?.pastes).toEqual(["  valid\n"]);
  expect(sanitizeTabPayload({ ...tab, draft: { text: "before" } })?.draft?.pastes).toEqual([]);
});

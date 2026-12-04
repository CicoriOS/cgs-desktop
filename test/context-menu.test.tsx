import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ContextMenu, SessionContextMenu, TabContextMenu, WorkspaceContextMenu, type ContextMenuItem } from "../src/desktop/ContextMenu";
import { TrashSessionDialog } from "../src/desktop/TrashDialog";
import { getLocale, setLocale, t } from "../src/i18n";

const original = getLocale();
const roots: { root: Root; document: Document }[] = [];
afterEach(async () => {
  for (const entry of roots.splice(0)) await act(async () => entry.root.unmount());
  setLocale(original);
  vi.unstubAllGlobals();
});

/** linkedom has no KeyboardEvent; React only reads `key` from the native event. */
function keydown(window: { Event: typeof Event }, key: string): Event {
  const event = new window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "key", { value: key });
  return event;
}

async function setup() {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  roots.push({ root, document: document as unknown as Document });
  return { window, document, root, doc: document as unknown as Document };
}

test("a context menu stays inside the viewport and runs one item", async () => {
  const { window, root, doc } = await setup();
  const picked = vi.fn();
  const onClose = vi.fn();
  const items: ContextMenuItem[] = [
    { key: "a", group: 0, label: "First", onSelect: picked },
    { key: "b", group: 1, label: "Second", onSelect: vi.fn() },
  ];
  await act(async () => root.render(<ContextMenu x={2000} y={2000} items={items} label="Test menu" onClose={onClose} />));
  const menu = doc.querySelector(".ctx-menu") as HTMLElement;
  expect(menu.getAttribute("role")).toBe("menu");
  expect(menu.getAttribute("aria-label")).toBe("Test menu");
  expect(menu.style.left).toBe("786px");
  expect(menu.style.top).toBe("542px");
  expect(doc.querySelectorAll(".ctx-item")).toHaveLength(2);
  expect(doc.querySelectorAll(".ctx-sep")).toHaveLength(1);

  await act(async () => (doc.querySelector(".ctx-item") as HTMLButtonElement).click());
  expect(picked).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();

  await act(async () => document.dispatchEvent(keydown(window, "Escape")));
  expect(onClose).toHaveBeenCalledTimes(2);
});

test("disabled items do not run; arrow keys walk enabled items", async () => {
  const { window, document, root, doc } = await setup();
  const disabledPick = vi.fn();
  const secondPick = vi.fn();
  await act(async () =>
    root.render(
      <ContextMenu
        x={20}
        y={20}
        items={[
          { key: "one", label: "One", onSelect: vi.fn() },
          { key: "two", label: "Two", disabled: true, onSelect: disabledPick },
          { key: "three", label: "Three", onSelect: secondPick },
        ]}
        onClose={() => {}}
      />,
    ),
  );
  (doc.querySelectorAll(".ctx-item")[1] as HTMLButtonElement).click();
  expect(disabledPick).not.toHaveBeenCalled();
  const menu = doc.querySelector(".ctx-menu") as HTMLElement;
  // linkedom has no document.activeElement or focus bookkeeping; both are part of the browser behavior this checks.
  const LinkedomWindow = window as unknown as { HTMLElement: { prototype: HTMLElement } };
  const proto = LinkedomWindow.HTMLElement.prototype;
  const originalFocus = proto.focus;
  let active: Element | undefined;
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
  proto.focus = function focus(this: HTMLElement) {
    active = this;
  };
  active = doc.querySelector(".ctx-item") ?? undefined;
  try {
    await act(async () => menu.dispatchEvent(keydown(window, "ArrowDown")));
    expect(active?.textContent).toBe("Three");
    await act(async () => menu.dispatchEvent(keydown(window, "ArrowUp")));
    expect(active?.textContent).toBe("One");
  } finally {
    proto.focus = originalFocus;
    delete (document as unknown as { activeElement?: Element }).activeElement;
  }
});

test("a click elsewhere or a resize closes the menu", async () => {
  const { window, document, root } = await setup();
  const onClose = vi.fn();
  await act(async () => root.render(<ContextMenu x={10} y={10} items={[{ key: "a", label: "A", onSelect: () => {} }]} onClose={onClose} />));
  await act(async () => window.dispatchEvent(new window.Event("mousedown")));
  expect(onClose).toHaveBeenCalledOnce();
  await act(async () => window.dispatchEvent(new window.Event("resize")));
  expect(onClose).toHaveBeenCalledTimes(2);
});

test("the session menu lists the ADR actions in order, marks trash dangerous, and flips archive to restore", async () => {
  const { root, doc } = await setup();
  const onClose = vi.fn();
  const onOpenTab = vi.fn();
  const onTrash = vi.fn();
  await act(async () =>
    root.render(
      <SessionContextMenu
        x={10}
        y={10}
        session={{ sessionPath: "/s/a.jsonl", cwd: "/w", title: "A chat" }}
        onClose={onClose}
        onOpenTab={onOpenTab}
        onOpenWindow={() => {}}
        onRename={() => {}}
        onCopyPath={() => {}}
        onArchive={() => {}}
        onTrash={onTrash}
      />,
    ),
  );
  expect([...doc.querySelectorAll(".ctx-label")].map((node) => node.textContent)).toEqual([
    t("menu.openTab"),
    t("menu.openWindow"),
    t("menu.rename"),
    t("menu.copyPath"),
    t("menu.archive"),
    t("menu.trash"),
  ]);
  expect(doc.querySelectorAll(".ctx-sep")).toHaveLength(2);
  expect((doc.querySelector(".ctx-item.danger .ctx-label") as HTMLElement).textContent).toBe(t("menu.trash"));
  await act(async () => (doc.querySelectorAll(".ctx-item")[3] as HTMLButtonElement).click());
  expect(onClose).toHaveBeenCalledOnce();
  // Closing is the caller's state change; the menu itself never unmounts a tree it does not own.
  expect(doc.querySelector(".ctx-menu")).not.toBeNull();

  const second = await setup();
  await act(async () =>
    second.root.render(<SessionContextMenu x={10} y={10} session={{ sessionPath: "/s/a.jsonl", cwd: "/w", title: "A chat" }} archived onClose={() => {}} onArchive={() => {}} onTrash={onTrash} />),
  );
  expect((second.doc.querySelector(".ctx-label") as HTMLElement).textContent).toBe(t("menu.unarchive"));
});

test("workspace and tab menus expose their consequences and disable unavailable closes", async () => {
  const { root, doc } = await setup();
  await act(async () =>
    root.render(
      <WorkspaceContextMenu
        x={10}
        y={10}
        cwd="/work/alpha"
        pinned={false}
        onClose={() => {}}
        onNewChat={() => {}}
        onTogglePin={() => {}}
        onReveal={() => {}}
        onArchiveIdle={() => {}}
        onRemove={() => {}}
      />,
    ),
  );
  expect([...doc.querySelectorAll(".ctx-label")].map((node) => node.textContent)).toEqual([t("menu.newChatHere"), t("side.pinWorkspace"), t("menu.reveal"), t("menu.archiveIdle"), t("side.removeWorkspace")]);
  expect([...doc.querySelectorAll(".ctx-detail")].map((node) => node.textContent)).toEqual([t("menu.archiveIdle.d"), t("side.removeWorkspace.d")]);

  const second = await setup();
  await act(async () =>
    second.root.render(
      <TabContextMenu x={10} y={10} label="A" canCloseOthers={false} canCloseRight={false} onClose={() => {}} onCloseTab={() => {}} onCloseOthers={() => {}} onCloseRight={() => {}} onRename={() => {}} onSplit={() => {}} onArchiveClose={() => {}} />,
    ),
  );
  const rows = [...second.doc.querySelectorAll(".ctx-item")] as HTMLButtonElement[];
  expect(rows.map((row) => row.disabled)).toEqual([false, true, true, false, false, false]);
  expect([...second.doc.querySelectorAll(".ctx-label")].map((node) => node.textContent)).toEqual([
    t("menu.tab.close"),
    t("menu.tab.closeOthers"),
    t("menu.tab.closeRight"),
    t("menu.rename"),
    t("menu.tab.split"),
    t("menu.tab.archiveClose"),
  ]);
});

async function trashDialog(onConfirm = vi.fn(async () => {}), onCancel = vi.fn(), onTrashed = vi.fn()) {
  const env = await setup();
  await act(async () =>
    env.root.render(
      <TrashSessionDialog
        request={{ sessionPath: "/s/a.jsonl", cwd: "/work/alpha", title: "Alpha", active: true }}
        onConfirm={onConfirm}
        onCancel={onCancel}
        onTrashed={onTrashed}
      />,
    ),
  );
  return { ...env, onConfirm, onCancel, onTrashed };
}

test("trash asks twice; only the final confirmation runs the operation", async () => {
  const onConfirm = vi.fn(async () => {});
  const onTrashed = vi.fn();
  const { root, doc } = await trashDialog(onConfirm, vi.fn(), onTrashed);
  expect(doc.querySelector(".trash-title")?.textContent).toBe(t("trash.title"));
  expect(doc.querySelector(".trash-body")?.textContent).toContain("Alpha");
  expect(doc.querySelector(".trash-active")?.textContent).toBe(t("trash.active"));
  expect(onConfirm).not.toHaveBeenCalled();
  await act(async () => (doc.querySelector(".trash-continue") as HTMLButtonElement).click());
  expect(doc.querySelector(".trash-title")?.textContent).toBe(t("trash.finalTitle"));
  expect(onConfirm).not.toHaveBeenCalled();
  await act(async () => (doc.querySelector(".trash-confirm") as HTMLButtonElement).click());
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(onConfirm).toHaveBeenCalledWith("/s/a.jsonl");
  expect(onTrashed).toHaveBeenCalledWith("/s/a.jsonl");
});

test("trash: back, cancel and Escape run nothing; a rejection stays visible", async () => {
  const onConfirm = vi.fn(async () => {});
  const onCancel = vi.fn();
  const first = await trashDialog(onConfirm, onCancel);
  await act(async () => (first.doc.querySelector(".trash-continue") as HTMLButtonElement).click());
  await act(async () => (first.doc.querySelector(".trash-back") as HTMLButtonElement).click());
  expect(first.doc.querySelector(".trash-title")?.textContent).toBe(t("trash.title"));
  await act(async () => first.doc.dispatchEvent(keydown(first.window, "Escape")));
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onConfirm).not.toHaveBeenCalled();

  const refusing = vi.fn(async () => {
    throw new Error("session_busy");
  });
  const second = await trashDialog(refusing);
  await act(async () => (second.doc.querySelector(".trash-continue") as HTMLButtonElement).click());
  await act(async () => (second.doc.querySelector(".trash-confirm") as HTMLButtonElement).click());
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(second.doc.querySelector(".trash-error")?.textContent).toBe(t("archive.error.busy"));
  expect(second.doc.querySelector(".trash-dialog")).not.toBeNull();
});

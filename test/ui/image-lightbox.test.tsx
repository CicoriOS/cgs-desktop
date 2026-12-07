import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ImageLightbox } from "../../src/ui/ImageLightbox";
import { ImageZoom, openImagePreview } from "../../src/ui/image-preview";

const FIRST = { src: "data:image/png;base64,iVBORw0KGgo=", title: "first.png" };
const SECOND = { src: "blob:https://example.com/picture", title: "second.jpg" };
const UNSAFE = { src: "https://example.com/external.png" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount() {
  const { window, document: dom } = parseHTML("<html><body><div id='root'></div></body></html>");
  const document = dom as unknown as Document;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Linkedom supplies the DOM and events, but not the browser's dialog top layer.
  const createElement = dom.createElement.bind(dom);
  vi.spyOn(dom, "createElement").mockImplementation((tag) => {
    const el = createElement(tag);
    return tag === "dialog" ? Object.assign(el, {
      showModal: () => el.setAttribute("open", ""),
      close: () => el.removeAttribute("open"),
    }) : el;
  });
  const root = createRoot(document.querySelector("#root")!);
  await act(async () => root.render(
    <>
      <ImageZoom items={[FIRST, UNSAFE, SECOND]} index={2}><img alt="open" /></ImageZoom>
      <ImageZoom items={[UNSAFE]} index={0}><img alt="external" /></ImageZoom>
      <ImageLightbox />
    </>,
  ));
  const read = <T extends HTMLElement = HTMLElement,>(selector: string) => document.querySelector<T>(selector);
  const dispatch = (target: HTMLElement, type: string, fields: object) => {
    target.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), fields));
  };
  const stage = () => {
    const frame = read<HTMLDivElement>(".image-lightbox-stage")!;
    Object.defineProperties(frame, {
      clientWidth: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 400 },
      getBoundingClientRect: { configurable: true, value: () => ({ left: 0, top: 0, width: 400, height: 400 }) },
      setPointerCapture: { configurable: true, value: () => {} },
    });
    const image = frame.querySelector("img")!;
    Object.defineProperties(image, {
      offsetWidth: { configurable: true, value: 400 },
      offsetHeight: { configurable: true, value: 300 },
    });
    return { frame, image };
  };
  const pointer = (target: HTMLElement, type: string, x: number, y: number, id = 1, pointerType = "touch") =>
    dispatch(target, `pointer${type}`, { pointerId: id, pointerType, button: 0, clientX: x, clientY: y });
  return {
    read,
    stage,
    pointer,
    dispatch,
    open: () => act(async () => openImagePreview([FIRST, SECOND], 0)),
    unmount: () => act(async () => root.unmount()),
  };
}

test("image triggers preserve the selected item while filtering unsafe sources, and the gallery supports buttons and keyboard", async () => {
  const { read, dispatch, unmount } = await mount();
  try {
    expect(read('[alt="external"]')?.parentElement?.getAttribute("role")).not.toBe("button");
    await act(async () => openImagePreview([FIRST, UNSAFE], 1));
    expect(read("dialog")).toBeNull();
    await act(async () => dispatch(read(".img-zoom")!, "keydown", { key: "Enter" }));
    expect(read("dialog[open] img")?.getAttribute("src")).toBe(SECOND.src);
    expect(read(".image-lightbox-position")?.textContent).toBe("2 / 2");
    expect(read("dialog a")?.getAttribute("download")).toBe(SECOND.title);
    expect(read("dialog a")?.getAttribute("href")).toBe(SECOND.src);

    await act(async () => read(".image-lightbox-prev")!.click());
    expect(read("dialog img")?.getAttribute("src")).toBe(FIRST.src);
    await act(async () => dispatch(read("dialog")!, "keydown", { key: "ArrowRight" }));
    expect(read("dialog img")?.getAttribute("src")).toBe(SECOND.src);
    await act(async () => dispatch(read("dialog")!, "keydown", { key: "Escape" }));
    expect(read("dialog")).toBeNull();
  } finally {
    await unmount();
  }
});

test("touch taps toggle controls or zoom, and pinching and panning stay anchored and bounded", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { read, open, stage, pointer, unmount } = await mount();
  try {
    await open();
    const { frame, image } = stage();
    const tap = () => {
      pointer(image, "down", 150, 200);
      pointer(frame, "up", 150, 200);
    };
    await act(async () => { tap(); vi.advanceTimersByTime(300); });
    expect(read("dialog header")?.hasAttribute("hidden")).toBe(true);
    await act(async () => { tap(); tap(); });
    expect(image.style.transform).toBe("translate3d(75px, 0px, 0) scale(2.5)");

    await act(async () => {
      pointer(image, "down", 200, 200);
      pointer(frame, "move", 900, 900);
      pointer(frame, "up", 900, 900);
    });
    expect(image.style.transform).toBe("translate3d(300px, 175px, 0) scale(2.5)");
    await act(async () => { tap(); tap(); });
    expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");

    await act(async () => {
      pointer(image, "down", 140, 200);
      pointer(image, "down", 160, 200, 2);
      pointer(frame, "move", 200, 200, 2);
    });
    expect(image.style.transform).toBe("translate3d(120px, 0px, 0) scale(3)");
    await act(async () => pointer(frame, "move", 380, 200, 2));
    expect(image.style.transform).toContain("scale(6)");
  } finally {
    await unmount();
  }
});

test("a fitted touch swipe changes images, and a downward drag fades before dismissing", async () => {
  const { read, open, stage, pointer, unmount } = await mount();
  try {
    await open();
    const first = stage();
    await act(async () => {
      pointer(first.image, "down", 220, 200);
      pointer(first.frame, "move", 140, 205);
      pointer(first.frame, "up", 140, 205);
    });
    expect(read("dialog img")?.getAttribute("src")).toBe(SECOND.src);

    const { frame, image } = stage();
    const backdrop = frame.style.backgroundColor;
    await act(async () => {
      pointer(image, "down", 200, 180);
      pointer(frame, "move", 200, 230);
    });
    expect(frame.style.backgroundColor).not.toBe(backdrop);
    expect(image.style.transform).toContain("50px, 0) scale(0.");
    await act(async () => pointer(frame, "cancel", 200, 230));
    expect(frame.style.backgroundColor).toBe(backdrop);
    await act(async () => {
      pointer(image, "down", 200, 180);
      pointer(frame, "move", 200, 300);
      pointer(frame, "up", 200, 300);
    });
    expect(read("dialog")).toBeNull();
  } finally {
    await unmount();
  }
});

test("mouse wheel zooms and a mouse click on the backdrop closes the preview", async () => {
  const { read, open, stage, pointer, dispatch, unmount } = await mount();
  try {
    await open();
    const { frame, image } = stage();
    await act(async () => dispatch(frame, "wheel", { deltaY: -1000, deltaMode: 0, clientX: 200, clientY: 200 }));
    expect(image.style.transform).toContain("scale(6)");
    await act(async () => dispatch(frame, "wheel", { deltaY: 1000, deltaMode: 0, clientX: 200, clientY: 200 }));
    await act(async () => {
      pointer(frame, "down", 10, 10, 1, "mouse");
      pointer(frame, "up", 10, 10, 1, "mouse");
    });
    expect(read("dialog")).toBeNull();
  } finally {
    await unmount();
  }
});

test("a desktop shell still receives the original preview payload instead of opening the DOM gallery", async () => {
  const { window } = parseHTML("<html></html>");
  const open = vi.fn(async () => {});
  Object.assign(window, { cgsDesktop: { imagePreview: { open } } });
  vi.stubGlobal("window", window);
  vi.resetModules();
  try {
    const { openImagePreview: openDesktop } = await import("../../src/ui/image-preview");
    openDesktop([FIRST, UNSAFE, SECOND], 2);
    expect(open).toHaveBeenCalledExactlyOnceWith({ items: [FIRST, SECOND], index: 1 });
  } finally {
    delete (window as unknown as Window).cgsDesktop;
    vi.resetModules();
  }
});

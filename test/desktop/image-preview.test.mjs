import { Buffer } from "node:buffer";
import { expect, test } from "vitest";
import {
  decodeImageDataUrl,
  isSafeImageSrc,
  mimeOfDataUrl,
  sanitizePreviewItem,
  sanitizePreviewPayload,
  suggestedFileName,
} from "../../desktop/image-preview.mjs";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const SVG = `data:image/svg+xml;charset=utf-8,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg'/>")}`;

test("only inline images and blobs may enter the preview window", () => {
  expect(isSafeImageSrc(PNG)).toBe(true);
  expect(isSafeImageSrc("data:image/jpeg;base64,YQ==")).toBe(true);
  expect(isSafeImageSrc(SVG)).toBe(true);
  expect(isSafeImageSrc("blob:http://localhost:5173/1a2b")).toBe(true);
  for (const unsafe of [
    "https://example.com/a.png",
    "http://localhost/a.png",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "",
  ]) expect(isSafeImageSrc(unsafe)).toBe(false);
  expect(isSafeImageSrc(undefined)).toBe(false);
});

test("the payload keeps every item safe and clamps the chosen index", () => {
  const payload = sanitizePreviewPayload({ items: [{ src: PNG, title: " one.png " }, { src: SVG, mimeType: "image/svg+xml" }], index: 99 });
  expect(payload).toEqual({ items: [{ src: PNG, title: "one.png", mimeType: "image/png" }, { src: SVG, mimeType: "image/svg+xml" }], index: 1 });
  expect(sanitizePreviewPayload({ items: [{ src: PNG }], index: -4 })).toMatchObject({ index: 0 });
  expect(sanitizePreviewPayload({ items: [] })).toBeUndefined();
  expect(sanitizePreviewPayload({ items: [{ src: PNG }, { src: "https://example.com/x.png" }] })).toBeUndefined();
  expect(sanitizePreviewItem({ src: PNG, title: "\u0000evil\nname", mimeType: "text/html" })).toEqual({ src: PNG, title: "evil name", mimeType: "image/png" });
});

test("save data keeps the original bytes and matches the announced type", () => {
  const decoded = decodeImageDataUrl(PNG);
  expect(decoded.mime).toBe("image/png");
  expect(decoded.bytes.equals(Buffer.from("iVBORw0KGgo=", "base64"))).toBe(true);
  expect(decodeImageDataUrl(SVG).bytes.toString("utf8")).toContain("<svg");
  expect(() => decodeImageDataUrl("data:text/html,hello")).toThrow();
  expect(() => decodeImageDataUrl("https://example.com/a.png")).toThrow();
  expect(mimeOfDataUrl("data:image/jpg;base64,YQ==")).toBe("image/jpeg");
});

test("save names stay inside the download directory and follow the image type", () => {
  expect(suggestedFileName({ title: "../../secret/photo.PNG", mimeType: "image/png" })).toBe("photo.png");
  expect(suggestedFileName({ title: "shot", mimeType: "image/jpeg" })).toBe("shot.jpg");
  expect(suggestedFileName({ title: "v1.2", mimeType: "image/webp" })).toBe("v1.2.webp");
  expect(suggestedFileName({ title: "", mimeType: "image/svg+xml" })).toBe("image.svg");
  expect(suggestedFileName({ title: "a:b?.png", mimeType: "image/png" })).toBe("a_b_.png");
});

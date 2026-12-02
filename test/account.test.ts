import { describe, expect, it } from "vitest";
import { toneOf } from "../src/ui/account";
import { avatarColor, avatarLetter } from "../src/ui/avatar";

describe("usage meter tone", () => {
  it("maps utilization thresholds to ok, warn, and high", () => {
    expect(toneOf(49)).toBe("ok");
    expect(toneOf(50)).toBe("warn");
    expect(toneOf(80)).toBe("high");
  });
});

describe("avatar placeholder", () => {
  it("matches the CGS console: first letter upper-cased, a stable colour per name", () => {
    expect(avatarLetter(" alice")).toBe("A");
    expect(avatarLetter("")).toBe("?");
    expect(avatarColor("alice")).toBe(avatarColor("alice"));
    expect(avatarColor("alice")).not.toBe(avatarColor("bob"));
  });
});

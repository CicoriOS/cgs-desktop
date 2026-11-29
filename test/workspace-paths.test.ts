import { expect, test } from "vitest";
import { baseName } from "../src/ui/format";
import { dirName } from "../src/ui/right/paths";

test("a Windows path shows its folder name, a POSIX path keeps working", () => {
  expect(baseName("C:\\Users\\klp")).toBe("klp");
  expect(baseName("C:\\Users\\klp\\")).toBe("klp");
  expect(baseName("C:/Users/klp/app")).toBe("app");
  expect(baseName("C:\\")).toBe("C:\\");
  expect(baseName("\\\\server\\share\\docs")).toBe("docs");
  expect(baseName("/home/u/project/")).toBe("project");
  expect(baseName("/")).toBe("/");
  // A backslash is an ordinary character in a POSIX name.
  expect(baseName("/home/u/a\\b")).toBe("a\\b");
});

test("the folder holding a dropped Windows file, drive roots included", () => {
  expect(dirName("C:\\Users\\klp\\notes.txt")).toBe("C:\\Users\\klp");
  expect(dirName("C:\\notes.txt")).toBe("C:\\");
  expect(dirName("/home/u/notes.txt")).toBe("/home/u");
});

test("a path from the current drive (no letter) is still a Windows path", () => {
  expect(baseName("\\ProgramData")).toBe("ProgramData");
  expect(baseName("\\Users")).toBe("Users");
});

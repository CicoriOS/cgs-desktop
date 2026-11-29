import { isWindowsPath } from "../format";

/** `path` relative to the workspace when it lies inside it. */
export const relativeTo = (cwd: string, path: string): string => (cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path);

/** The absolute path of one a tool reported, which is usually relative to the workspace. */
export const absoluteIn = (cwd: string, path: string): string => (path.startsWith("/") ? path : `${cwd}/${path}`);

/** The folder that holds `path`; a Windows path splits at `\` too, and a file in a drive root answers `C:\`. */
export const dirName = (path: string): string => {
  const cut = isWindowsPath(path) ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/");
  const dir = path.slice(0, Math.max(0, cut));
  return /^[A-Za-z]:$/.test(dir) ? `${dir}${path[cut]}` : dir;
};

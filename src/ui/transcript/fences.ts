interface Fence {
  marker: "`" | "~";
  length: number;
  language: string;
  indent: number;
}

/** A Markdown fence starts at most three spaces in; its first info word names the language. */
export function readFence(line: string): Fence | undefined {
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return undefined;
  const indent = match[1]!.length;
  const run = match[2]!;
  const info = match[3]!;
  const marker = run[0] === "`" ? "`" : "~";
  if (marker === "`" && info.includes("`")) return undefined;
  return { marker, length: run.length, language: /^\s*(\S+)/.exec(info)?.[1]?.toLowerCase() ?? "", indent };
}

export function closesFence(line: string, fence: Pick<Fence, "marker" | "length">): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!match && match[1]![0] === fence.marker && match[1]!.length >= fence.length;
}

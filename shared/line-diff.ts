/** Line diff for review screens. Pure; falls back to remove-all/add-all past a size bound. */
export type DiffLine = { kind: "same" | "added" | "removed"; text: string };
export type DiffBlock = DiffLine | { kind: "skip"; count: number };
const MAX_CELLS = 4_000_000;

export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.split("\n"), b = after === "" ? [] : after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const head = a.slice(0, start).map(text => ({ kind: "same" as const, text }));
  const tail = a.slice(endA).map(text => ({ kind: "same" as const, text }));
  const x = a.slice(start, endA), y = b.slice(start, endB);
  if (x.length * y.length > MAX_CELLS) {
    return [...head, ...x.map(text => ({ kind: "removed" as const, text })), ...y.map(text => ({ kind: "added" as const, text })), ...tail];
  }
  // Longest common subsequence over the changed middle.
  const width = y.length + 1, table = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
    table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  const middle: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { middle.push({ kind: "same", text: x[i] }); i++; j++; }
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) middle.push({ kind: "removed", text: x[i++] });
    else middle.push({ kind: "added", text: y[j++] });
  }
  while (i < x.length) middle.push({ kind: "removed", text: x[i++] });
  while (j < y.length) middle.push({ kind: "added", text: y[j++] });
  return [...head, ...middle, ...tail];
}

/** Keep `context` unchanged lines around each change and fold the rest. */
export function foldDiff(lines: readonly DiffLine[], context = 2): DiffBlock[] {
  const near = lines.map((_, index) => lines.slice(Math.max(0, index - context), index + context + 1).some(line => line.kind !== "same"));
  const blocks: DiffBlock[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (near[index]) { blocks.push(lines[index]!); continue; }
    const last = blocks.at(-1);
    if (last?.kind === "skip") last.count++; else blocks.push({ kind: "skip", count: 1 });
  }
  return blocks;
}

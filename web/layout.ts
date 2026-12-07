/**
 * Pane layout as a split tree over the open agents (by index into the `open` list).
 *
 *   pane:  "0"
 *   split: "r(0,1)"  side by side      "c(0,1)"  stacked
 *   sizes: "r:30:70(0,1)"              percentages, one per child
 *
 * Kept in the URL next to `open`, so a layout survives reloads and can be shared.
 */
export type Pane = { t: "p"; i: number };
export type Split = { t: "s"; d: "r" | "c"; c: LayoutNode[]; w?: number[] };
export type LayoutNode = Pane | Split;
export type Zone = "left" | "right" | "top" | "bottom" | "center";

export function encode(node: LayoutNode): string {
  if (node.t === "p") return String(node.i);
  const sizes = node.w && node.w.length === node.c.length ? `:${node.w.map((x) => Math.round(x)).join(":")}` : "";
  return `${node.d}${sizes}(${node.c.map(encode).join(",")})`;
}

export function decode(text: string | null | undefined): LayoutNode | null {
  if (!text) return null;
  let at = 0;
  const parse = (): LayoutNode | null => {
    const digits = /^\d+/.exec(text.slice(at));
    if (digits) {
      at += digits[0].length;
      return { t: "p", i: Number(digits[0]) };
    }
    const head = /^([rc])((?::\d+(?:\.\d+)?)*)\(/.exec(text.slice(at));
    if (!head) return null;
    at += head[0].length;
    const children: LayoutNode[] = [];
    for (;;) {
      const child = parse();
      if (!child) return null;
      children.push(child);
      if (text[at] === ",") at += 1;
      else if (text[at] === ")") {
        at += 1;
        break;
      } else return null;
    }
    const w = head[2] ? head[2].slice(1).split(":").map(Number) : undefined;
    return { t: "s", d: head[1] as "r" | "c", c: children, ...(w && w.length === children.length ? { w } : {}) };
  };
  const node = parse();
  return node && at === text.length ? node : null;
}

/** The automatic layout for n panes: one row up to three, then rows of up to three. */
export function auto(n: number): LayoutNode {
  if (n <= 1) return { t: "p", i: 0 };
  const row = (from: number, to: number): LayoutNode =>
    to - from === 1 ? { t: "p", i: from } : { t: "s", d: "r", c: Array.from({ length: to - from }, (_, k) => ({ t: "p", i: from + k }) as Pane) };
  if (n <= 3) return row(0, n);
  const rows = Math.ceil(n / 3);
  const per = Math.ceil(n / rows);
  const c: LayoutNode[] = [];
  for (let from = 0; from < n; from += per) c.push(row(from, Math.min(n, from + per)));
  return { t: "s", d: "c", c };
}

const leaves = (node: LayoutNode): number[] => (node.t === "p" ? [node.i] : node.c.flatMap(leaves));

/** Collapses one-child splits, merges a split into a parent of the same direction, fixes sizes. */
function tidy(node: LayoutNode): LayoutNode | null {
  if (node.t === "p") return node;
  const kids: LayoutNode[] = [];
  const sizes: number[] = [];
  node.c.forEach((child, k) => {
    const t = tidy(child);
    if (!t) return;
    const share = node.w?.[k] ?? 100 / node.c.length;
    if (t.t === "s" && t.d === node.d) {
      const inner = t.w ?? t.c.map(() => 100 / t.c.length);
      t.c.forEach((g, j) => (kids.push(g), sizes.push((share * inner[j]) / 100)));
    } else {
      kids.push(t);
      sizes.push(share);
    }
  });
  if (!kids.length) return null;
  if (kids.length === 1) return kids[0];
  const total = sizes.reduce((a, b) => a + b, 0) || 1;
  const w = sizes.map((x) => (x * 100) / total);
  const even = w.every((x) => Math.abs(x - 100 / w.length) < 0.5);
  return { t: "s", d: node.d, c: kids, ...(even ? {} : { w }) };
}

/** Makes `node` cover exactly panes 0..n-1: drops unknown ones, adds missing ones on the right. */
export function normalize(node: LayoutNode | null, n: number): LayoutNode {
  if (n <= 0) return { t: "p", i: 0 };
  if (!node) return auto(n);
  const seen = new Set<number>();
  const prune = (x: LayoutNode): LayoutNode | null => {
    if (x.t === "p") {
      if (x.i >= n || seen.has(x.i)) return null;
      seen.add(x.i);
      return x;
    }
    const kept = x.c.map((c, k) => ({ c: prune(c), w: x.w?.[k] })).filter((e): e is { c: LayoutNode; w: number | undefined } => !!e.c);
    if (!kept.length) return null;
    return { t: "s", d: x.d, c: kept.map((e) => e.c), ...(x.w ? { w: kept.map((e) => e.w ?? 100 / kept.length) } : {}) };
  };
  let out = prune(node);
  const missing = Array.from({ length: n }, (_, i) => i).filter((i) => !seen.has(i));
  for (const i of missing) out = out ? { t: "s", d: "r", c: [out, { t: "p", i }] } : { t: "p", i };
  return tidy(out!) ?? auto(n);
}

/** Removes pane `index` and renumbers the ones after it. */
export function removeAt(node: LayoutNode, index: number): LayoutNode | null {
  const walk = (x: LayoutNode): LayoutNode | null => {
    if (x.t === "p") return x.i === index ? null : { t: "p", i: x.i > index ? x.i - 1 : x.i };
    const kept = x.c.map((c, k) => ({ c: walk(c), w: x.w?.[k] })).filter((e): e is { c: LayoutNode; w: number | undefined } => !!e.c);
    if (!kept.length) return null;
    return { t: "s", d: x.d, c: kept.map((e) => e.c), ...(x.w ? { w: kept.map((e) => e.w ?? 100 / kept.length) } : {}) };
  };
  const out = walk(node);
  return out ? tidy(out) : null;
}

/** Puts pane `index` beside pane `target` on the given side (the pane must not be in the tree yet). */
export function insertBeside(node: LayoutNode, target: number, index: number, side: Exclude<Zone, "center">): LayoutNode {
  const d: "r" | "c" = side === "left" || side === "right" ? "r" : "c";
  const before = side === "left" || side === "top";
  const fresh: Pane = { t: "p", i: index };
  const walk = (x: LayoutNode): LayoutNode => {
    if (x.t === "p") return x.i === target ? { t: "s", d, c: before ? [fresh, x] : [x, fresh] } : x;
    // Same direction as the parent: become a sibling there instead of nesting.
    const hit = x.c.findIndex((c) => c.t === "p" && c.i === target);
    if (hit >= 0 && x.d === d) {
      const c = [...x.c];
      c.splice(before ? hit : hit + 1, 0, fresh);
      let w: number[] | undefined;
      if (x.w) {
        w = [...x.w];
        const half = w[hit] / 2;
        w[hit] = half;
        w.splice(before ? hit : hit + 1, 0, half);
      }
      return { t: "s", d, c, ...(w ? { w } : {}) };
    }
    return { ...x, c: x.c.map(walk) };
  };
  return tidy(walk(node)) ?? node;
}

/** Changes the sizes of one split, found by its path of child indexes from the root. */
export function resize(node: LayoutNode, path: number[], w: number[]): LayoutNode {
  if (!path.length) return node.t === "s" ? { ...node, w } : node;
  if (node.t === "p") return node;
  const [k, ...rest] = path;
  return { ...node, c: node.c.map((c, j) => (j === k ? resize(c, rest, w) : c)) };
}

export const panesOf = leaves;

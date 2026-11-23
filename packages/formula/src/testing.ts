import type { Node } from "./tree.ts";

/** A compact form for expected trees. Corpus expectations are written by hand in this notation. */
export function sexpr(node: Node | null): string {
  if (node === null) return "_";
  switch (node.k) {
    case "number":
      return node.raw;
    case "string":
      return JSON.stringify(node.value);
    case "logical":
      return node.value ? "TRUE" : "FALSE";
    case "error":
      return node.code;
    case "ref":
      return `${node.by === "id" ? "#" : "@"}${JSON.stringify(node.key)}`;
    case "call":
      return `(${[node.name, ...node.args.map(sexpr)].join(" ")})`;
    case "unary":
      return `(${node.op === "-" ? "neg" : "pos"} ${sexpr(node.arg)})`;
    case "percent":
      return `(% ${sexpr(node.arg)})`;
    case "paren":
      return `(paren ${sexpr(node.arg)})`;
    case "binary":
      return `(${node.op} ${sexpr(node.left)} ${sexpr(node.right)})`;
  }
}

/** The same tree with `paren` nodes removed, for comparing grouping. */
export function withoutParens(node: Node | null): Node | null {
  if (node === null) return null;
  switch (node.k) {
    case "paren":
      return withoutParens(node.arg);
    case "unary":
    case "percent":
      return { ...node, arg: withoutParens(node.arg)! };
    case "binary":
      return { ...node, left: withoutParens(node.left)!, right: withoutParens(node.right)! };
    case "call":
      return { ...node, args: node.args.map(withoutParens) };
    default:
      return node;
  }
}

/** A small seeded generator, so a failing case reproduces. */
export function rng(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

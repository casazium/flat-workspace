import { encodeName } from "./lexer.ts";
import type { Node, RefNode } from "./tree.ts";

/** Direct children in source order. Empty arguments are skipped. */
function childrenOf(node: Node): Node[] {
  switch (node.k) {
    case "call":
      return node.args.filter((arg): arg is Node => arg !== null);
    case "unary":
    case "percent":
    case "paren":
      return [node.arg];
    case "binary":
      return [node.left, node.right];
    default:
      return [];
  }
}

/**
 * Print a parser-reachable tree. Keeps each number's spelling and every `paren` node, so reparsing gives the same
 * tree, ignoring spans. Uses an explicit stack, so a long operator chain can't overflow.
 */
export function print(tree: Node | null): string {
  if (tree === null) return "";
  const out: string[] = [];
  const stack: (Node | string)[] = [tree];
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (typeof item === "string") {
      out.push(item);
      continue;
    }
    switch (item.k) {
      case "number":
        out.push(item.raw);
        break;
      case "string":
        out.push(`"${item.value.replaceAll('"', '""')}"`);
        break;
      case "logical":
        out.push(item.value ? "TRUE" : "FALSE");
        break;
      case "error":
        out.push(item.code);
        break;
      case "ref":
        out.push(item.by === "id" ? `[#${item.key}]` : `[${encodeName(item.key)}]`);
        break;
      case "call": {
        out.push(`${item.name}(`);
        stack.push(")");
        for (let i = item.args.length - 1; i >= 0; i--) {
          const arg = item.args[i]!;
          if (arg !== null) stack.push(arg);
          if (i > 0) stack.push(";");
        }
        break;
      }
      case "unary":
        out.push(item.op);
        stack.push(item.arg);
        break;
      case "percent":
        stack.push("%", item.arg);
        break;
      case "paren":
        out.push("(");
        stack.push(")", item.arg);
        break;
      case "binary":
        stack.push(item.right, item.op, item.left);
        break;
    }
  }
  return out.join("");
}

/** Every call, in source order. */
export function calls(tree: Node | null): Extract<Node, { k: "call" }>[] {
  if (tree === null) return [];
  const found: Extract<Node, { k: "call" }>[] = [];
  const stack: Node[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.k === "call") found.push(node);
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return found;
}

/** Every reference, in source order. */
export function references(tree: Node | null): RefNode[] {
  if (tree === null) return [];
  const found: RefNode[] = [];
  const stack: Node[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.k === "ref") found.push(node);
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return found;
}

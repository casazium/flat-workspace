import type { Page } from "./api.ts";

export type PageNode = { page: Page; children: PageNode[] };

/**
 * The sidebar's tree. The server lists parents before children and siblings in order; this keeps that order. A page
 * whose parent isn't in the list (trashed, or not loaded) is shown at the top level rather than hidden.
 */
export function pageTree(pages: readonly Page[]): PageNode[] {
  const nodes = new Map(pages.map((page) => [page.id, { page, children: [] as PageNode[] }]));
  const roots: PageNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.page.parentId === null ? undefined : nodes.get(node.page.parentId);
    // A page can't be its own ancestor; a cycle in bad data would otherwise hide every page in it.
    if (parent !== undefined && !isAncestor(node, parent, nodes)) parent.children.push(node);
    else roots.push(node);
  }
  const bySortKey = (a: PageNode, b: PageNode) => (a.page.sortKey < b.page.sortKey ? -1 : a.page.sortKey > b.page.sortKey ? 1 : a.page.id < b.page.id ? -1 : 1);
  const sort = (list: PageNode[]) => {
    list.sort(bySortKey);
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return roots;
}

function isAncestor(node: PageNode, candidate: PageNode, nodes: Map<string, PageNode>): boolean {
  const seen = new Set<string>();
  for (let at: PageNode | undefined = candidate; at !== undefined && !seen.has(at.page.id); ) {
    if (at === node) return true;
    seen.add(at.page.id);
    at = at.page.parentId === null ? undefined : nodes.get(at.page.parentId);
  }
  return false;
}

/**
 * The pages a page is in, outermost first, from its parent's id. Only those in the list: it starts after a parent that
 * isn't there, as for a guest whose page's own parent isn't shared with them, and stops at a loop in bad data.
 */
export function pagesAbove(pages: readonly Page[], parentId: string | null): Page[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const above: Page[] = [];
  for (let at = parentId === null ? undefined : byId.get(parentId); at !== undefined && !above.includes(at); at = at.parentId === null ? undefined : byId.get(at.parentId)) above.unshift(at);
  return above;
}

export const pageTitle = (page: Pick<Page, "title">): string => (page.title.trim() === "" ? "Untitled" : page.title);

import { RefStore } from "@workspace/editor/tiptap";
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { ApiError, type Api, type Me, type Page } from "./api.ts";
import type { Connect } from "./connection.ts";
import { PageEditor } from "./PageEditor.tsx";
import { pageTitle, pageTree, type PageNode } from "./tree.ts";

/**
 * The workspace (M1 plan, PR 5): a sidebar of pages and the open page. Paths are "/" and "/p/<page id>". Page rows
 * come from apps/server; bodies come from apps/sync through `connect`.
 */
export type WorkspaceProps = { api: Api; connect: Connect; path: string; navigate: (path: string) => void };

type Load = { state: "loading" } | { state: "signed-out" } | { state: "failed"; message: string } | { state: "ready"; me: Me };

export const pagePath = (id: string) => `/p/${encodeURIComponent(id)}`;
export function pageIdOf(path: string): string | null {
  if (!path.startsWith("/p/")) return null;
  try {
    const id = decodeURIComponent(path.slice(3));
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

export function Workspace({ api, connect, path, navigate }: WorkspaceProps) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [pages, setPages] = useState<Page[]>([]);
  const [trash, setTrash] = useState<Page[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = pageIdOf(path);
  // Titles and names for page links and mentions; kept current as pages change and members load.
  const refs = useMemo(() => new RefStore(), []);
  useEffect(() => refs.setPages(pages.map(({ id, title, icon }) => ({ id, title, icon }))), [refs, pages]);
  const ready = load.state === "ready";
  useEffect(() => {
    if (!ready) return;
    let live = true;
    api
      .members()
      .then((members) => live && refs.setMembers(members))
      .catch(() => {
        // Mentions of people show "Someone" until the list loads; nothing else depends on it.
      });
    return () => {
      live = false;
    };
  }, [api, refs, ready]);

  const fail = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 401) setLoad({ state: "signed-out" });
    else setError((e as Error).message);
  }, []);

  const refresh = useCallback(async () => {
    setPages(await api.listPages());
  }, [api]);

  useEffect(() => {
    let live = true;
    api
      .me()
      .then(async (me) => {
        const list = await api.listPages();
        if (!live) return;
        setPages(list);
        setLoad({ state: "ready", me });
      })
      .catch((e: unknown) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) setLoad({ state: "signed-out" });
        else setLoad({ state: "failed", message: (e as Error).message });
      });
    return () => {
      live = false;
    };
  }, [api]);

  const act = (work: () => Promise<void>) => () => {
    setError(null);
    work().catch(fail);
  };
  const newPage = (parentId: string | null) =>
    act(async () => {
      const page = await api.createPage(parentId === null ? {} : { parentId });
      await refresh();
      navigate(pagePath(page.id));
    });
  const showTrash = act(async () => setTrash(trash === null ? await api.listPages(true) : null));
  const restore = (id: string) =>
    act(async () => {
      await api.restorePage(id);
      setTrash(await api.listPages(true));
      await refresh();
    });
  const signOut = act(async () => {
    await api.signOut();
    setLoad({ state: "signed-out" });
  });

  if (load.state === "loading") return <main className="page">Loading…</main>;
  if (load.state === "failed") {
    return (
      <main className="page narrow">
        <h1>Can't load the workspace</h1>
        <p className="problem">{load.message}</p>
      </main>
    );
  }
  if (load.state === "signed-out") {
    return (
      <main className="page narrow">
        <h1>Sign in with your invite link</h1>
        <p>This workspace is invite-only for now. Open the invite link you were sent to sign in.</p>
      </main>
    );
  }

  const open = selected === null ? undefined : pages.find((p) => p.id === selected);
  return (
    <div className="workspace">
      <nav className="sidebar" aria-label="Pages">
        <header>
          <strong>{load.me.workspace.name}</strong>
          <span className="who">{load.me.user.name}</span>
        </header>
        <button type="button" onClick={newPage(null)}>
          + New page
        </button>
        <PageList nodes={pageTree(pages)} selected={selected} navigate={navigate} onAdd={newPage} />
        <footer>
          <button type="button" className="link" onClick={showTrash} aria-expanded={trash !== null}>
            Trash
          </button>
          <button type="button" className="link" onClick={signOut}>
            Sign out
          </button>
        </footer>
        {trash === null ? null : (
          <ul className="trash" aria-label="Trash">
            {trash.length === 0 ? <li>The trash is empty.</li> : null}
            {trash.map((page) => (
              <li key={page.id}>
                <span>{pageTitle(page)}</span>
                <button type="button" className="link" onClick={restore(page.id)}>
                  Restore
                </button>
              </li>
            ))}
          </ul>
        )}
      </nav>
      <main className="main">
        {error === null ? null : (
          <p className="problem" role="alert">
            {error}
          </p>
        )}
        {selected === null ? (
          <p className="empty">{pages.length === 0 ? "No pages yet. Create one to start writing." : "Pick a page, or create a new one."}</p>
        ) : open === undefined ? (
          <p className="empty">This page isn't in the workspace. It may be in the trash.</p>
        ) : (
          <PageView
            key={open.id}
            page={open}
            connect={connect}
            refs={refs}
            openPage={(id) => navigate(pagePath(id))}
            onRename={(title) =>
              act(async () => {
                await api.updatePage(open.id, { title });
                await refresh();
              })()
            }
            onTrash={act(async () => {
              await api.trashPage(open.id);
              await refresh();
              navigate("/");
            })}
          />
        )}
      </main>
    </div>
  );
}

function PageList({ nodes, selected, navigate, onAdd }: { nodes: PageNode[]; selected: string | null; navigate: (path: string) => void; onAdd: (parentId: string) => () => void }) {
  if (nodes.length === 0) return null;
  return (
    <ul>
      {nodes.map(({ page, children }) => (
        <li key={page.id}>
          <span className="row">
            <a
              href={pagePath(page.id)}
              aria-current={page.id === selected ? "page" : undefined}
              onClick={(e) => {
                e.preventDefault();
                navigate(pagePath(page.id));
              }}
            >
              {page.icon === null ? null : <span className="icon">{page.icon}</span>}
              {pageTitle(page)}
            </a>
            <button type="button" className="add" aria-label={`New page inside ${pageTitle(page)}`} onClick={onAdd(page.id)}>
              +
            </button>
          </span>
          <PageList nodes={children} selected={selected} navigate={navigate} onAdd={onAdd} />
        </li>
      ))}
    </ul>
  );
}

type PageViewProps = { page: Page; connect: Connect; refs: RefStore; openPage: (id: string) => void; onRename: (title: string) => void; onTrash: () => void };
function PageView({ page, connect, refs, openPage, onRename, onTrash }: PageViewProps) {
  const [title, setTitle] = useState(page.title);
  const commit = () => {
    if (title !== page.title) onRename(title);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
    if (e.key === "Escape") setTitle(page.title);
  };
  return (
    <article className="page-view">
      <header>
        <input className="title" aria-label="Page title" placeholder="Untitled" value={title} maxLength={2000} onChange={(e) => setTitle(e.target.value)} onBlur={commit} onKeyDown={onKey} />
        <button type="button" className="link" onClick={onTrash}>
          Move to trash
        </button>
      </header>
      <PageEditor pageId={page.id} connect={connect} refs={refs} openPage={openPage} />
    </article>
  );
}

import { schemaFingerprint } from "@workspace/editor";
import { RefStore } from "@workspace/editor/tiptap";
import { localName, notSchema, ofUser, type LocalServices } from "../offline/local.ts";
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { ApiError, type Api, type Me, type Page } from "./api.ts";
import { SignIn } from "./SignIn.tsx";
import type { Connect } from "./connection.ts";
import { PageEditor, type LocalOption } from "./PageEditor.tsx";
import { pageTitle, pageTree, type PageNode } from "./tree.ts";

/**
 * The workspace (M1 plan, PR 5): a sidebar of pages and the open page. Paths are "/" and "/p/<page id>". Page rows
 * come from apps/server; bodies come from apps/sync through `connect`.
 */
/** `local` keeps a copy of each page on this device (step 8); without it, pages load from the server only. */
/** `signInError`: the code Google sign-in came back with, if it failed (M2 PR 7). */
export type WorkspaceProps = { api: Api; connect: Connect; path: string; navigate: (path: string) => void; local?: LocalServices; signInError?: string | null };

/** Local copies are keyed by this, so a copy made under an older schema is never mounted. */
export const SCHEMA = schemaFingerprint();

/**
 * `offline`: the server couldn't be reached, so the workspace opened from what this device saved last time.
 * `no-workspace`: signed in, but a member of no workspace yet.
 */
type Load =
  | { state: "loading" }
  | { state: "signed-out" }
  | { state: "no-workspace"; email: string }
  | { state: "failed"; message: string }
  | { state: "ready"; me: Me; offline?: boolean };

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

export function Workspace({ api, connect, path, navigate, local, signInError = null }: WorkspaceProps) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [pages, setPages] = useState<Page[]>([]);
  const [trash, setTrash] = useState<Page[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = pageIdOf(path);
  // Titles and names for page links and mentions; kept current as pages change and members load.
  const refs = useMemo(() => new RefStore(), []);
  useEffect(() => refs.setPages(pages.map(({ id, title, icon }) => ({ id, title, icon }))), [refs, pages]);
  const ready = load.state === "ready";
  // Copies made under another schema can't be mounted; delete them once, when the workspace opens.
  useEffect(() => {
    if (ready) void local?.purge(notSchema(SCHEMA)).catch(() => {});
  }, [local, ready]);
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

  const signedOut = useCallback(() => {
    local?.forget();
    setLoad({ state: "signed-out" });
  }, [local]);
  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) signedOut();
      else setError((e as Error).message);
    },
    [signedOut],
  );
  // Keep the snapshot current, so the workspace can open offline with the latest page list.
  useEffect(() => {
    if (load.state === "ready" && load.offline !== true) local?.remember({ me: load.me, pages });
  }, [local, load, pages]);

  const refresh = useCallback(async () => {
    setPages(await api.listPages());
  }, [api]);

  // Bumped to load again, after signing in.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    (async () => {
      const account = await api.account();
      // The workspace opened last on this device, if the account is still in it; otherwise the first.
      const last = local?.lastWorkspace();
      const chosen = account.workspaces.find((w) => w.id === last) ?? account.workspaces[0];
      if (chosen === undefined) return live && setLoad({ state: "no-workspace", email: account.user.email });
      api.useWorkspace(chosen.id);
      local?.rememberWorkspace(chosen.id);
      const list = await api.listPages();
      if (!live) return;
      setPages(list);
      setLoad({ state: "ready", me: { user: { id: account.user.id, name: account.user.name ?? account.user.email }, workspace: { id: chosen.id, name: chosen.name } } });
    })().catch((e: unknown) => {
      if (!live) return;
      if (e instanceof ApiError && e.status === 401) return signedOut();
      const saved = e instanceof ApiError && e.status === 0 ? local?.recall() : null;
      if (saved) {
        api.useWorkspace(saved.me.workspace.id);
        setPages(saved.pages);
        setLoad({ state: "ready", me: saved.me, offline: true });
      } else setLoad({ state: "failed", message: (e as Error).message });
    });
    return () => {
      live = false;
    };
  }, [api, local, signedOut, attempt]);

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
    // Nothing of this person's pages stays on the device after they sign out.
    if (load.state === "ready") await local?.purge(ofUser(load.me.user.id));
    api.useWorkspace(null);
    signedOut();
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
      <SignIn
        api={api}
        title="Sign in"
        next="workspace"
        returned={signInError}
        intro={<p>Enter your email address, and we'll send you a code to sign in with. New here? Open the invite link you were sent.</p>}
        onSignedIn={() => {
          setLoad({ state: "loading" });
          setAttempt((n) => n + 1);
        }}
      />
    );
  }
  if (load.state === "no-workspace") {
    return (
      <main className="page narrow">
        <h1>No workspace yet</h1>
        <p>
          You're signed in as <strong>{load.email}</strong>, but you aren't in a workspace. Open an invite link to join one.
        </p>
        <button type="button" className="link" onClick={signOut}>
          Sign out
        </button>
        {error === null ? null : (
          <p className="problem" role="alert">
            {error}
          </p>
        )}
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
          {load.offline === true ? (
            <span className="offline-note" role="note">
              Offline: showing the pages saved on this device.
            </span>
          ) : null}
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
            {...(local === undefined ? {} : { local: { name: localName(load.me.user.id, SCHEMA, open.id), open: local.open } })}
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

type PageViewProps = { page: Page; connect: Connect; refs: RefStore; openPage: (id: string) => void; local?: LocalOption; onRename: (title: string) => void; onTrash: () => void };
function PageView({ page, connect, refs, openPage, local, onRename, onTrash }: PageViewProps) {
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
      <PageEditor pageId={page.id} connect={connect} refs={refs} openPage={openPage} {...(local === undefined ? {} : { local })} />
    </article>
  );
}

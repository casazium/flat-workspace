import { schemaFingerprint } from "@workspace/editor";
import { TermsGate } from "../legal/TermsGate.tsx";
import { findBlock, RefStore } from "@workspace/editor/tiptap";
import { localName, notSchema, ofUser, ofUserNotIn, olderUnsent, pageOfName, finishDiscards, purgeCopies, readSnapshot, SNAPSHOT_KEY, sparedRows, sweepOthers, unsentOf, type LocalServices } from "../offline/local.ts";
import type { LinkRow, MemberRow, RowTitle, ShareRow, SubtreeRow, TrashedPage, WorkspaceLinkRow, WorkspaceRow } from "../rows/queries.ts";
import { ELSEWHERE_DEFAULT, type Notification } from "../rows/notifications.ts";
import type { Favorite } from "../rows/favorites.ts";
import type { RowService, Rows } from "../rows/store.ts";
import type { Section, Unsaved } from "../rows/writes.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { DatabaseView } from "../database/DatabaseView.tsx";
import { RowProperties } from "../database/RowProperties.tsx";
import type { DatabaseData, RowPage } from "../rows/databases.ts";
import { ApiError, SIGN_OUT_PENDING_KEY, type AiStatus, type Api, type InlineRequest, type InlineLine, type Me, type Page, type Role, type VersionBody, type MailStatus } from "./api.ts";
import { SignIn } from "./SignIn.tsx";
import type { Connect } from "./connection.ts";
import { AiScreen } from "../ai/AiScreen.tsx";
import { MemberAi, PrivateAi } from "../ai/PrivateAi.tsx";
import { TokensScreen } from "../ai/TokensScreen.tsx";
import { PlanScreen } from "./PlanScreen.tsx";
import { DeleteAccount, DeleteWorkspace } from "./Deletion.tsx";
import { Sessions } from "./Sessions.tsx";
import { ChatPanel } from "../ai/ChatPanel.tsx";
import { Dots } from "../ai/Working.tsx";
import { CantOpen, type OpenFailure } from "./CantOpen.tsx";
import { InlineAssist } from "../ai/InlineAssist.tsx";
import { MailNotice } from "./MailNotice.tsx";
import { Members } from "./Members.tsx";
import { SlackConnection, type SlackOutcome } from "./SlackConnection.tsx";
import { EarlyText } from "./EarlyText.tsx";
import { landingPage, without } from "./landing.ts";
import { MoveDialog } from "./MoveDialog.tsx";
import { NewWorkspace, NewWorkspaceDialog } from "./NewWorkspace.tsx";
import { PagePath, type PathStep } from "./PagePath.tsx";
import { AI_PATH, DEVICE_PATH, EXPORT_PATH, IMPORT_PATH, isSettings, LINKS_PATH, MEMBERS_PATH, PLAN_PATH, SETTINGS, SETTINGS_PATH, settingsFor, TOKENS_PATH } from "./settings.ts";
import { General, SettingsArea } from "./SettingsArea.tsx";
import { Dialog } from "./Dialog.tsx";
import { ShareDialog } from "./ShareDialog.tsx";
import { LinkSection } from "../links/LinkSection.tsx";
import { linkUrl } from "../links/token.ts";
import { WorkspaceLinks } from "../links/WorkspaceLinks.tsx";
import { claimAttachmentCache, clearAttachmentCache, dropAttachmentCopies } from "../attachments/cache.ts";
import { memberAttachments, versionAttachments } from "../attachments/source.ts";
import { createExports, type Exports } from "../exports/client.ts";
import { ExportScreen } from "../exports/ExportScreen.tsx";
import { createImports, type Imports } from "../imports/client.ts";
import { ImportScreen } from "../imports/ImportScreen.tsx";
import { PageEditor, type EditorState, type LocalOption, SHORT_STATES, STATE_LABEL, stateClass } from "./PageEditor.tsx";
import type { Device } from "../install/device.ts";
import { DevicePanel, InstallSteps, UpdateNotice, type Waiting } from "./DevicePanel.tsx";
import { Favorites } from "./Favorites.tsx";
import { SearchDialog, type Titled } from "./SearchDialog.tsx";
import { onlineNow } from "./online.ts";
import { TrashedNotice } from "./TrashedNotice.tsx";
import { trashLines } from "./trashLines.ts";
import { TrashScreen } from "./TrashScreen.tsx";
import { TabTitle } from "../tabTitle.ts";
import { TemplatePicker, type PendingRequest, type Place } from "./TemplatePicker.tsx";
import { HistoryPanel, VersionView, type HistoryApi } from "./HistoryPanel.tsx";
import { CommentsPanel, useThreads, type CommentsPanelProps, type ThreadSource } from "./CommentsPanel.tsx";
import type { CommentWrites, Thread } from "../rows/comments.ts";
import { CantSee, useShares, type Audience, type Mentioned, type ShareSource } from "./CantSee.tsx";
import type { Person } from "./commentDraft.ts";
import { Inbox, placeOf } from "./Inbox.tsx";
import { hashOf, targetOf, type Target } from "./target.ts";
import { pagesAbove, pageTitle, pageTree, type PageNode } from "./tree.ts";
import { useNarrow } from "./narrow.ts";
import { describeUnsaved, unsavedReason, unsavedText } from "./unsaved.ts";
import { Icon } from "../ui/Icon.tsx";
import { useStill } from "../ui/still.ts";
import { Menu, type MenuItem } from "../ui/Menu.tsx";

/**
 * The workspace (M1 plan, PR 5): a sidebar of pages and the open page. Paths are "/" and "/p/<page id>". Page rows,
 * the trash and the people mentions can name come from the device's synced rows (M2 PR 10a), which PowerSync keeps
 * current. Changes are written there too and reach apps/server through PowerSync's upload queue (10b), so they work
 * offline; what the server refuses is listed under "Couldn't save". Bodies come from apps/sync through `connect`.
 *
 * Members also have a Private section, pages only they can see (10c), and an account in more than one workspace
 * switches between them from the menu on its name. Every workspace's rows are in the one database of the signed-in person, so a
 * switch changes only which workspace is read, and works offline. Settings holds the screens about the workspace and the account (settings.ts); owners and admins manage members there (11a),
 * and the app follows the person's own role as their membership row changes. Members and above share workspace pages
 * with guests from the page's share dialog (11b), and move pages, in and out of their Private section too (11c).
 *
 * A guest sees the pages shared with them, and the pages under those, from their own `guest_page` rows (11d). They edit,
 * add pages inside, move and trash only the pages shared with them to edit; their changes are written to those rows,
 * which the server turns into changes to the pages. They have no top level, no Private section, and can't share.
 */
/** `local` keeps a copy of each page on this device (step 8); without it, pages load from the server only. */
/** `signInError`: the code Google sign-in came back with, if it failed (M2 PR 7). */
/** `origin`: where links to pages point (M2 PR 12c); the page's own origin unless a test says otherwise. */
export type WorkspaceProps = {
  api: Api;
  connect: Connect;
  rows: RowService;
  path: string;
  /** The place in the page to open at: a thread or a block (M5 PR 2). */
  hash?: string;
  /** The workspace a link from an email is in, to open instead of the last one used here (M5 PR 3). */
  wanted?: string | null;
  navigate: (path: string, options?: { replace?: boolean }) => void;
  local?: LocalServices;
  signInError?: string | null;
  /** How connecting Slack went, just back from there (M5 PR 5). */
  slackOutcome?: SlackOutcome | null;
  origin?: string;
  /** The app on this device: installing, new versions and storage (M1b PR 1). */
  device?: Device;
  /** Import jobs on apps/server (M4 PR 3); made from `api`'s workspace when not given. */
  imports?: Imports;
  /** The whole-workspace export's client (decision 0120); tests pass one. */
  exports?: Exports;
  /** Loads the app again; tests replace it. A tab does so when another signs out offline (M7 PR 6d). */
  reloadApp?: () => void;
};

/** How often a sign-out waiting for the server is tried again while the sign-in screen shows (M7 PR 6d). */
export const SIGN_OUT_RETRY_MS = 30_000;
/** What the sign-in screen says while a sign-out made offline waits for the server (M7 PR 6d; decision 0098). */
export const SIGN_OUT_PENDING_TEXT =
  "You're signed out on this device, and what you had on it has been deleted. It couldn't reach the server, so it will tell it the next time it's online. To end the session sooner, sign in on another device and end this one under Settings → This device → Where you're signed in.";

/** Local copies are keyed by this, so a copy made under an older schema is never mounted. */
export const SCHEMA = schemaFingerprint();

/**
 * `offline`: the server couldn't be reached, so the workspace opened from what this device synced last time.
 * `no-workspace`: signed in, but a member of no workspace yet.
 */
type Load =
  | { state: "loading" }
  | { state: "signed-out" }
  | { state: "no-workspace"; email: string; userId: string; name: string | null }
  | { state: "terms"; email: string; userId: string }
  | { state: "failed"; failure: OpenFailure }
  | { state: "ready"; me: Me; role: Role; offline?: boolean };

export const pagePath = (id: string) => `/p/${encodeURIComponent(id)}`;
/** Whether the person has just come back from Stripe's Checkout, which returns to `/plan?checkout=done` (M7 PR 2). */
export const backFromCheckout = (search: string = window.location.search): boolean => new URLSearchParams(search).get("checkout") === "done";

/** Whether two answers about AI say the same: each of their fields, all plain values, is the same. */
export function sameStatus(a: AiStatus | null, b: AiStatus | null): boolean {
  if (a === null || b === null) return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof AiStatus>;
  return [...keys].every((key) => Object.is(a[key], b[key]));
}
/** What others said to the reader (M5 PR 2). */
export const INBOX_PATH = "/inbox";
/** What was moved to the trash (decision 0131). */
export const TRASH_PATH = "/trash";
/** How long the page list waits for what stands over it, which a slow server could otherwise hold up. */
export const LIST_WAIT_MS = 500;
/** How often the text waiting to be sent is looked at again; unlike rows, nothing tells when it changes. */
const WAITING_MS = 3_000;
/** How long Reload waits for a write it may have caused. */
export const RELOAD_MS = 3_000;
/** How long Move waits for the device's rows before saying so. */
export const MOVE_SLOW_MS = 4_000;
/** How long a template's copy may take to reach the device before opening it says it isn't there (M1b PR 4). */
export const ARRIVAL_MS = 30_000;
const noChanges = () => () => {};
export function pageIdOf(path: string): string | null {
  if (!path.startsWith("/p/")) return null;
  try {
    const id = decodeURIComponent(path.slice(3));
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

/**
 * Deletes this user's page copies whose page is no longer anywhere in their synced rows (M2 PR 10a). Only after a full
 * sync: before one, an empty database would mean deleting everything.
 */
export async function reconcile(rows: Rows, local: LocalServices | undefined, userId: string, titles: ReadonlyMap<string, string> = new Map()): Promise<string[]> {
  if (local === undefined || !rows.synced()) return [];
  const gone = ofUserNotIn(userId, await rows.pageIds());
  // Words the server never had go with the copy: the person is told, before they do (decision 0164).
  const lost = new Set(unsentOf(local, userId).filter(gone).flatMap((name) => pageOfName(name) ?? []));
  if (lost.size > 0) await rows.recordLost([...lost].map((pageId) => ({ pageId, title: titles.get(pageId) ?? null })));
  const purged = await purgeCopies(local, gone);
  // A mark whose copy isn't there, or can't be listed, would be found, and told of, again after every sync.
  for (const name of unsentOf(local, userId).filter(gone)) local.markUnsent(name, false);
  return purged;
}

/** The ids of this user's pages with text on this device that the server hasn't saved. */
const unsentPagesOf = (local: LocalServices | undefined, userId: string): string[] => (local === undefined ? [] : [...new Set(unsentOf(local, userId).map((name) => pageOfName(name)).filter((id) => id !== null))]);

/** What signing out would delete. `changes` is null when some wait but, with nothing opened, can't be counted. */
type Unsent = { changes: number | null; pages: string[] };

/** For what a button near the end of the page list opens below itself: in view, not past the list's edge.
 * Braces: an effect's or a ref's value is its cleanup, and newer browsers' scrollIntoView returns a promise. */
const intoView = (el: Element | null): void => {
  el?.scrollIntoView?.({ block: "nearest" });
};

/** `over`: asked in a dialog over the workspace; the terms' screen has it in its place. */
function SignOutQuestion({ unsent, stay, signOut, over = false }: { unsent: Unsent; stay: () => void; signOut: () => void; over?: boolean }) {
  const count = unsent.changes === null ? null : unsent.changes + unsent.pages.length;
  const question = (
    <>
      <p>
        {count === null ? "Changes on this device haven't" : count === 1 ? "1 change on this device hasn't" : `${count} changes on this device haven't`} reached the server yet. Signing out deletes {count === 1 ? "it" : "them"}.
      </p>
      {unsent.pages.length === 0 ? null : <p>Text written on {unsent.pages.map((title) => (title === "a page" ? title : `“${title}”`)).join(", ")} is waiting. Open the page while you're online to send it.</p>}
      <button type="button" onClick={stay}>
        Stay signed in
      </button>
      <button type="button" className="danger" onClick={signOut}>
        Sign out anyway
      </button>
    </>
  );
  if (over) {
    return (
      <Dialog className="sign-out-dialog" role="alertdialog" labelledBy="sign-out-heading" onClose={stay}>
        <h2 id="sign-out-heading">Sign out with unsaved changes</h2>
        {question}
      </Dialog>
    );
  }
  return (
    <div className="confirm" role="alertdialog" aria-label="Sign out with unsaved changes" ref={intoView}>
      {question}
    </div>
  );
}

/** How long the members screen waits for the members and the plan before it shows its buttons without them. */
export const MEMBERS_WAIT_MS = 3_000;

export function Workspace({ api, connect, rows: rowService, path, hash = "", wanted = null, navigate, local, signInError = null, slackOutcome = null, origin = location.origin, imports: givenImports, exports: givenExports, device, reloadApp = () => location.reload() }: WorkspaceProps) {
  const deviceState = useSyncExternalStore(device?.subscribe ?? noChanges, () => device?.state() ?? null);
  const imports = useMemo(() => givenImports ?? createImports(undefined, () => api.workspace()), [givenImports, api]);
  const exports = useMemo(() => givenExports ?? createExports(undefined, () => api.workspace()), [givenExports, api]);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [rows, setRows] = useState<Rows | null>(null);
  const [pages, setPages] = useState<Page[]>([]);
  // The reader's own Private pages in this workspace (M2 PR 10c).
  const [privatePages, setPrivatePages] = useState<Page[]>([]);
  // Every workspace this account is in, as the device's rows have them, for switching.
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([]);
  // Everyone in this workspace, for the members screen and for naming people in the "couldn't save" list.
  const [members, setMembers] = useState<MemberRow[]>([]);
  // The reader's notifications in this workspace (M5 PR 2).
  const [notifications, setNotifications] = useState<Notification[]>([]);
  // Whether what goes unread here is emailed to the reader (M5 PR 3).
  const [elsewhere, setElsewhere] = useState(ELSEWHERE_DEFAULT);
  // The pages the reader starred in this workspace, and whether this server takes stars (M1b PR 1).
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [features, setFeatures] = useState<readonly string[]>([]);
  // How email is going, for whoever runs the server (decision 0139).
  const [mail, setMail] = useState<MailStatus | null | undefined>(undefined);
  // Null while the trash isn't shown, and until its pages are read.
  const [trash, setTrash] = useState<TrashedPage[] | null>(null);
  // The new workspace's dialog (decision 0129), a request for one that got no answer, and those made since the app
  // opened: theirs before the device has their rows.
  const [making, setMaking] = useState(false);
  const workspacePending = useRef<string | null>(null);
  const makingBusy = useRef(false);
  const madeHere = useRef(new Set<string>());
  // The page whose share dialog is open, and its shares (M2 PR 11b).
  const [sharing, setSharing] = useState<string | null>(null);
  const [shares, setShares] = useState<ShareRow[]>([]);
  // The open share dialog's links, and whether the workspace allows them (M2 PR 12c).
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [linksEnabled, setLinksEnabled] = useState(true);
  // Every link in the workspace, and its switch, read while the links or members screen is open (M2 PR 12d).
  const [workspaceLinks, setWorkspaceLinks] = useState<WorkspaceLinkRow[] | null>(null);
  const [workspaceLinksOn, setWorkspaceLinksOn] = useState(true);
  // The page whose move dialog is open, and it with the pages under it (M2 PR 11c).
  const [moving, setMoving] = useState<string | null>(null);
  // The template picker (M1b PR 4), and the copy it made that hasn't reached the device yet: until it does, opening it
  // says "Opening…", not that the page isn't there.
  const [picking, setPicking] = useState(false);
  const [arriving, setArriving] = useState<string | null>(null);
  // An empty workspace's picker stays until a page is opened, even once a copy it made arrives: its Try again and its
  // message mustn't vanish with the emptiness.
  const [starting, setStarting] = useState(false);
  // The template request that got no answer, shared by the workspace's pickers, so the empty workspace's picker and the
  // dialog retry with one id. It belongs to the workspace it was made in.
  const templatePending = useRef<PendingRequest | null>(null);
  // A database's row opened on its own (M3 PR 3): rows aren't in the sidebar's pages, so it is read by id.
  // Undefined while it is being read; null when the device holds no such row.
  const [openRow, setOpenRow] = useState<RowPage | null | undefined>(undefined);
  // Whether that row was made here and the server doesn't know it yet, read with it: `creating` comes with the whole
  // workspace, which is later, and a body opened in between is refused.
  const [rowIsNew, setRowIsNew] = useState(false);
  // The open database, or the open row's: its properties, views and rows.
  const [database, setDatabase] = useState<DatabaseData | null>(null);
  const [subtree, setSubtree] = useState<SubtreeRow[] | null>(null);
  const [synced, setSynced] = useState(false);
  // Still in the workspace, as the device's rows tell after each full sync.
  const [member, setMember] = useState(true);
  // Pages made here whose creation hasn't reached the server: apps/sync can't open their bodies yet.
  const [creating, setCreating] = useState<ReadonlySet<string>>(new Set());
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(new Set());
  // The pages a guest may edit (M2 PR 11d); members edit every workspace page.
  const [editable, setEditable] = useState<ReadonlySet<string>>(new Set());
  // The pages a guest may comment on (M5 PR 1); members comment on every page they see.
  const [commentable, setCommentable] = useState<ReadonlySet<string>>(new Set());
  const [unsaved, setUnsaved] = useState<Unsaved[]>([]);
  // What pages with words waiting are called, by id.
  const waitingTitles = useRef(new Map<string, string>());
  // Signing out would delete this many changes that haven't reached the server; null when not asked.
  const [unsent, setUnsent] = useState<Unsent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = pageIdOf(path);
  // Titles and names for page links and mentions; kept current as pages and people change.
  const refs = useMemo(() => new RefStore(), []);
  useEffect(() => refs.setPages([...pages, ...privatePages].map(({ id, title, icon }) => ({ id, title, icon }))), [refs, pages, privatePages]);
  const ready = load.state === "ready";
  const userId = ready ? load.me.user.id : null;
  const workspaceId = ready ? load.me.workspace.id : null;
  useEffect(() => {
    templatePending.current = null;
  }, [workspaceId]);
  // Whether AI answers here and where requests go (M6 PR 1): asked when the workspace opens, on coming back online, on
  // leaving the AI screen, when the window comes back to the front, and when an answer was refused because AI was
  // turned off or its key stopped working: an admin may have changed it from another device. Guests have none.
  // Whether the browser is online isn't kept here: a change would draw the whole workspace again, its 10,000 pages
  // too, in every open tab; Ask AI and chat each follow it themselves.
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const knownStatus = useRef(aiStatus);
  knownStatus.current = aiStatus;
  /** Which workspace it is of. After a switch the last one's stays until the next is known, which a choice about privacy may not. */
  const [statusOf, setStatusOf] = useState<string | null>(null);
  const knownStatusOf = useRef(statusOf);
  knownStatusOf.current = statusOf;
  const aiStatusHere = statusOf === workspaceId ? aiStatus : null;
  const role = ready ? load.role : null;
  const onAiScreen = path === AI_PATH;
  // Only the latest question's answer counts: an earlier one that comes back later is out of date.
  const aiAsked = useRef(0);
  const askAiStatus = () => {
    const n = ++aiAsked.current;
    if (workspaceId === null || role === null || role === "guest") {
      setAiToldFor(workspaceId);
      return setAiStatus(null);
    }
    const asked = workspaceId;
    // Neither is set to what it is already: React may draw the workspace again even then.
    const told = () => (aiToldFor === asked ? undefined : setAiToldFor(asked));
    api.aiStatus().then(
      (status) => {
        // The same answer again keeps what's there, so asking on focus or on coming back online draws nothing.
        if (n === aiAsked.current && api.workspace() === asked && knownStatusOf.current !== asked) setStatusOf(asked);
        if (n === aiAsked.current && api.workspace() === asked && !sameStatus(knownStatus.current, status)) setAiStatus(status);
        if (n === aiAsked.current) told();
      },
      (error: unknown) => {
        if (n !== aiAsked.current) return;
        told();
        // A definite no (an earlier server without AI, or access gone) takes AI away. Anything else, from no connection
        // to a server restarting, leaves what was last known, so an open panel and its answer stay.
        if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)) setAiStatus(null);
      },
    );
  };
  useEffect(askAiStatus, [workspaceId, role, onAiScreen]);
  /** The person's choice about their Private pages (decision 0177). Known at once from the server's yes: asking again may fail. */
  const allowPrivate = async (allowed: boolean) => {
    const asked = workspaceId;
    try {
      await api.setAiPrivate(allowed);
      if (api.workspace() === asked) setAiStatus((s) => (s === null || knownStatusOf.current !== asked ? s : { ...s, privateAllowed: allowed }));
    } finally {
      // Also after a failure: it may have been saved though its answer was lost.
      askAiStatusLater.current();
    }
  };
  const askAiStatusLater = useRef(askAiStatus);
  askAiStatusLater.current = askAiStatus;
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === "visible") askAiStatusLater.current();
    };
    // Back online, it is asked whether the window is in front or not, as an answer refused offline left it unknown.
    const back = () => askAiStatusLater.current();
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    window.addEventListener("online", back);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("focus", again);
      window.removeEventListener("online", back);
    };
  }, []);
  // What stands under the Inbox is drawn once both of what can stand over it are known: Chat, which the server says, and
  // Favorites, read from this device. Drawn sooner, "New" and the pages would move down just as someone presses them.
  const sidebar = useRef<HTMLElement>(null);
  const [aiToldFor, setAiToldFor] = useState<string | null>(null);
  const [readFor, setReadFor] = useState<string | null>(null);
  const [lateFor, setLateFor] = useState<string | null>(null);
  // Each opening waits for its own, one come back to as well.
  useEffect(
    () => () => {
      setAiToldFor(null);
      setReadFor(null);
      setLateFor(null);
    },
    [workspaceId],
  );
  const listReady = lateFor === workspaceId || (readFor === workspaceId && aiToldFor === workspaceId);
  useEffect(() => {
    if (workspaceId === null || listReady) return;
    const timer = setTimeout(() => setLateFor(workspaceId), LIST_WAIT_MS);
    return () => clearTimeout(timer);
  }, [workspaceId, listReady]);
  // Nothing that is being pressed is moved by the list, or by what comes later, as from a first sync or an admin turning
  // AI on. The list is of the workspace it was ready for: a switch takes it away at once.
  const [listFor, listFavorites, chatOffered, listPages, listPrivate] = useStill([listReady ? workspaceId : null, favorites, aiStatus?.available === true, pages, privatePages], sidebar);
  const showingTrash = path === TRASH_PATH;
  useEffect(() => {
    if (!showingTrash) setTrash(null);
  }, [showingTrash]);
  // The share dialog belongs to the page it was opened on. Closed as the next one is drawn, not after, as are the page
  // list, search and "New workspace": a press in between would be undone (decision 0165).
  useLayoutEffect(() => {
    setSharing(null);
    setMoving(null);
    setPicking(false);
    setStarting(false);
  }, [selected, workspaceId]);
  const emptyForMember = ready && load.role !== "guest" && path === "/" && synced && pages.length === 0 && privatePages.length === 0;
  useEffect(() => {
    if (emptyForMember) setStarting(true);
  }, [emptyForMember]);
  useEffect(() => {
    if (arriving === null) return;
    const wait = setTimeout(() => setArriving(null), ARRIVAL_MS);
    return () => clearTimeout(wait);
  }, [arriving]);
  // Copies made under another schema can't be mounted: delete them once, when the workspace opens, but not those with
  // edits the server hasn't saved. The page takes those over when it's opened (PageEditor).
  useEffect(() => {
    if (!ready || local === undefined) return;
    const unsentNames = local.unsentCopies();
    void purgeCopies(local, (name) => notSchema(SCHEMA)(name) && !unsentNames.has(name)).catch(() => {});
  }, [local, ready]);

  // Each load keeps only the rows of the person it opens for, and those of anyone whose changes still wait to upload
  // (decision 0121): whatever a sign-out or removal couldn't delete at the
  // time (another tab, or PowerSync's shared worker, still had it open) goes now.
  const sweep = useCallback(
    (keep: string | null) => {
      // Recent pages (search, M1b PR 2) go wherever other people's rows go.
      local?.forgetRecent?.(keep);
      void rowService.sweep(keep, local === undefined ? undefined : sparedRows(local, keep)).catch(() => {});
    },
    [rowService, local],
  );
  // `person` is signed out, by choice (`finishSignOut` has cleared the device) or because their session ended. With
  // `keep`, their rows stay: their changes still wait to upload, and are sent once they sign in again, whoever signs in
  // between (decision 0121). When a session ends, nothing else of that person's stays (M7 PR 6d):
  // their page copies go but those holding unsaved edits, and their recent pages and kept files go. Other people's
  // copies are left to the next sign-in's sweep, as before.
  const signedOut = useCallback(
    (person: string | null, keep: boolean, ended = true) => {
      const last = local?.recall()?.user.id ?? null;
      local?.forget();
      if (person !== null && !keep) {
        local?.markRowsUnsent(person, false);
        // A session that ended may have been ended by a sign-out another tab is still clearing up after: its note stays
        // until that tab, or the next load, is done with it.
        if (!ended) local?.markDiscard(person, false);
      }
      sweep(keep ? person : null);
      if (ended && last !== null) {
        local?.forgetRecent?.(null);
        if (local !== undefined) {
          const unsentNames = local.unsentCopies();
          void purgeCopies(local, (name) => ofUser(last)(name) && !unsentNames.has(name)).catch(() => {});
        }
        void dropAttachmentCopies().catch(() => {});
      }
      // Whoever signs in next starts with nothing of theirs.
      setMaking(false);
      workspacePending.current = null;
      setLoad({ state: "signed-out" });
    },
    [local, sweep],
  );
  // A sign-out made offline waits for the server (M7 PR 6d): the sign-in screen says so until it's sent.
  const [signOutWaiting, setSignOutWaiting] = useState(() => api.signOutPending?.() === true);
  // Sent as soon as the device is online again, and every half minute in case the server was down instead, not only at
  // the next request. Whatever sends it, the notice goes.
  useEffect(() => {
    if (!signOutWaiting) return;
    let live = true;
    const send = () =>
      void api.finishSignOut?.().then(
        (done) => live && done && setSignOutWaiting(false),
        () => {},
      );
    const off = api.onSignOutSent?.(() => live && setSignOutWaiting(false));
    addEventListener("online", send);
    const timer = setInterval(send, SIGN_OUT_RETRY_MS);
    return () => {
      live = false;
      off?.();
      removeEventListener("online", send);
      clearInterval(timer);
    };
  }, [api, signOutWaiting]);
  // Another tab signed out: this one loads again, which closes its rows and pages and finds itself signed out, rather
  // than keep the device's data open or write to it. Offline the pending note says so, and online that nobody is
  // signed in here now (decision 0136); without it, this tab saw only its rows go, and said they'd been removed from
  // the workspace. So does a tab still showing one person once someone else has signed in from another: the browser has
  // one session, and it's theirs now (decision 0121).
  // Not while this tab is signing out itself: another may notice first, and this one has still to clear the device.
  const leavingNow = useRef(false);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === SIGN_OUT_PENDING_KEY && e.newValue !== null) return reloadApp();
      if (e.key === SNAPSHOT_KEY && e.newValue === null && userId !== null && !leavingNow.current) return reloadApp();
      const now = e.key === SNAPSHOT_KEY ? readSnapshot(e.newValue) : null;
      if (now !== null && userId !== null && now.user.id !== userId) reloadApp();
    };
    addEventListener("storage", onStorage);
    return () => removeEventListener("storage", onStorage);
  }, [reloadApp, userId]);
  const fail = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), []);

  // Held apart from the load below, which mustn't start again because the default is a new function at each render.
  const reloadNow = useRef(reloadApp);
  reloadNow.current = reloadApp;
  // Bumped to load again, after signing in.
  const [attempt, setAttempt] = useState(0);
  // The workspaces this device's rows have held since the app opened.
  const held = useRef(new Set<string>());
  useEffect(() => {
    let live = true;
    let opened: Rows | null = null;
    // Set once this try has failed: its rows are closed, and what they still say is the next try's to find out.
    let over = false;
    const open = (id: string) => {
      sweep(id);
      // The session ended while open: the rows stay only if they hold changes not yet uploaded (M7 PR 6d). If they
      // can't be counted, they stay.
      opened = rowService.open(id, (someoneElse) => {
        if (!live || over) return;
        // This one opens again as whoever is signed in now, and what this person has here stays (decision 0121).
        if (someoneElse === true) return reloadNow.current();
        const rows = opened;
        // Nothing is kept for later once the person has signed out, offline included.
        void (rows === null ? Promise.resolve(1) : rows.unsent().catch(() => 1)).then((n) => {
          if (!live) return;
          // The session ended, but someone else had already opened the app from another tab: theirs is left alone.
          const last = local?.recall()?.user.id ?? id;
          if (last !== id) return reloadNow.current();
          const keep = api.signOutPending?.() !== true && n > 0;
          if (keep) local?.markRowsUnsent(id, true);
          signedOut(id, keep);
        });
      });
      setRows(opened);
      return opened;
    };
    // The one a link asks for, else the one opened last on this device, if the account is in it; otherwise the first.
    const choose = <W extends { id: string }>(id: string, workspaces: W[]): W | undefined => {
      const last = local?.lastWorkspace(id);
      return workspaces.find((w) => w.id === wanted) ?? workspaces.find((w) => w.id === last) ?? workspaces[0];
    };
    let discarded: string[] = [];
    (async () => {
      // Someone who chose to sign out or delete their account when the app died: finished before anything opens.
      if (local !== undefined && local.discards().length > 0) discarded = await finishDiscards(local, rowService.remove);
      if (!live) return;
      const account = await api.account();
      // Not the server's answer, such as the page a hotel's network puts in front: the server wasn't reached.
      if (typeof account?.user?.id !== "string") throw new ApiError(0, "can't reach the server");
      const chosen = choose(account.user.id, account.workspaces);
      if (!live) return;
      setFeatures(account.features ?? []);
      setMail(account.mail);
      // Nothing opens until the beta terms in force are accepted (decision 0107); an earlier server doesn't say.
      if (account.termsAccepted === false) return setLoad({ state: "terms", email: account.user.email, userId: account.user.id });
      // Other people's page copies are deleted, M1's included, except those holding edits not yet saved (M2 PR 13d).
      if (local !== undefined) void sweepOthers(local, account.user.id).catch(() => {});
      // Kept attachments may be someone else's: they go unless they're this person's (M4 PR 1).
      void claimAttachmentCache(account.user.id).catch(() => {});
      if (chosen === undefined) {
        // In no workspace, so nothing of this person's should stay on the device: removed while the app was closed.
        local?.markRowsUnsent(account.user.id, false);
        sweep(null);
        if (local !== undefined) void purgeCopies(local, ofUser(account.user.id)).catch(() => {});
        return setLoad({ state: "no-workspace", email: account.user.email, userId: account.user.id, name: account.user.name });
      }
      const me = { user: { id: account.user.id, name: account.user.name ?? account.user.email }, workspace: { id: chosen.id, name: chosen.name } };
      api.useWorkspace(chosen.id, me.user.id);
      local?.rememberWorkspace(me.user.id, chosen.id);
      local?.remember({ user: me.user, ...(account.features === undefined ? {} : { features: account.features }) });
      open(me.user.id);
      setLoad({ state: "ready", me, role: chosen.role });
    })().catch(async (e: unknown) => {
      if (!live) return;
      if (e instanceof ApiError && e.status === 401) {
        setSignOutWaiting(api.signOutPending?.() === true);
        // The person last signed in here: their rows stay if they were noted to hold changes not yet uploaded, but
        // never after a sign-out (M7 PR 6d).
        const last = local?.recall()?.user.id ?? null;
        return signedOut(last, last !== null && local !== undefined && api.signOutPending?.() !== true && sparedRows(local, null).has(last));
      }
      const wordsOf = (why: unknown) => (why instanceof Error ? why.message : String(why));
      const failed = (unreadable?: string) => {
        over = true;
        // The next try opens the rows again, so these don't stay open behind it.
        void opened?.close().catch(() => {});
        opened = null;
        setRows(null);
        setLoad({ state: "failed", failure: { status: e instanceof ApiError ? e.status : null, message: wordsOf(e), ...(unreadable === undefined ? {} : { unreadable }) } });
      };
      // Offline: open what this device synced for whoever was signed in last.
      const saved = e instanceof ApiError && e.status === 0 ? local?.recall() : null;
      if (saved === null || saved === undefined) return failed();
      if (discarded.includes(saved.user.id)) return signedOut(saved.user.id, false);
      let chosen;
      try {
        chosen = choose(saved.user.id, await open(saved.user.id).workspaces(saved.user.id));
      } catch (why) {
        // The device's copy can't be read: said, rather than "Loading…" for good.
        if (live) failed(wordsOf(why));
        return;
      }
      if (!live) return;
      if (chosen === undefined) return failed();
      api.useWorkspace(chosen.id, saved.user.id);
      setFeatures(saved.features ?? []);
      setLoad({ state: "ready", me: { user: saved.user, workspace: { id: chosen.id, name: chosen.name } }, role: chosen.role, offline: true });
    });
    return () => {
      live = false;
      void opened?.close().catch(() => {});
    };
  }, [api, local, rowService, sweep, signedOut, attempt]);

  // Reads the workspace's rows again whenever PowerSync changes them, and reconciles after each full sync.
  useEffect(() => {
    if (rows === null || userId === null || workspaceId === null) return;
    let live = true;
    let started = 0;
    let shown = 0;
    // What the pages with words waiting are called, for when one is gone: read while the device still has its row.
    const learnTitles = async () => {
      const waiting = unsentPagesOf(local, userId);
      if (waiting.length === 0) return;
      for (const [id, title] of await rows.titles(waiting)) waitingTitles.current.set(id, title);
    };
    const settle = () => void reconcile(rows, local, userId, waitingTitles.current).catch(() => {});
    const read = async () => {
      const order = ++started;
      await learnTitles();
      // Asked before the rows are read. A first sync that ends while they are being read would otherwise make rows from
      // before it look like the whole answer, and a workspace that hadn't arrived yet look like one they were removed from.
      const done = rows.synced();
      const [list, mine, people, gone, all, made, back, refused, everyone, mayEdit, mayComment, told, toldElsewhere, starred] = await Promise.all([
        rows.pages(workspaceId),
        rows.privatePages(workspaceId),
        rows.people(workspaceId),
        showingTrash ? rows.trash(workspaceId) : Promise.resolve(null),
        rows.workspaces(userId),
        rows.creating(),
        rows.restoring(),
        rows.unsaved(),
        rows.members(workspaceId),
        rows.editable(workspaceId),
        rows.commentable(workspaceId),
        rows.notifications(workspaceId),
        rows.elsewhere(workspaceId),
        rows.favorites(workspaceId),
      ]);
      // A slower read that started earlier must not put back what a later one has replaced.
      if (!live || order < shown) return;
      shown = order;
      const current = all.find((w) => w.id === workspaceId);
      const inWorkspace = current !== undefined;
      // A role or a name changed elsewhere (or by this person, refused or not) reaches the device as their rows.
      if (current !== undefined) {
        const { name, role: now } = current;
        setLoad((l) => (l.state === "ready" && l.me.workspace.id === workspaceId && (l.role !== now || l.me.workspace.name !== name) ? { ...l, role: now, me: { ...l.me, workspace: { id: workspaceId, name } } } : l));
      }
      setMembers(everyone);
      setNotifications(told);
      setElsewhere(toldElsewhere);
      setFavorites(starred);
      setReadFor(workspaceId);
      setPages(list);
      setPrivatePages(mine);
      setWorkspaces(all);
      setCreating(made);
      setRestoring(back);
      setEditable(mayEdit);
      setCommentable(mayComment);
      setUnsaved(refused);
      refs.setMembers(people);
      if (gone !== null) setTrash(gone);
      // Nor is a workspace just joined empty: its pages come with it.
      setSynced(done && inWorkspace);
      if (inWorkspace) held.current.add(workspaceId);
      // Before the first full sync an absent workspace only means it hasn't arrived yet.
      if (!done || inWorkspace) return setMember(true);
      if (held.current.has(workspaceId)) return setMember(false);
      // Never here: one just joined, which a sync can end without, or one they were removed from while away. The server
      // knows which; when it can't say, what the device has stands. A later read asks again.
      const inIt = await api.account().then((a) => a.workspaces.some((w) => w.id === workspaceId), () => madeHere.current.has(workspaceId));
      if (live && order === shown) setMember(inIt);
    };
    const reread = () =>
      void read().catch(() => {
        if (live) setError("Can't read this device's copy of the workspace. Reload the page to try again.");
      });
    reread();
    const offChange = rows.onChange(reread);
    const offSynced = rows.onSynced(() => {
      reread();
      settle();
    });
    settle();
    return () => {
      live = false;
      offChange();
      offSynced();
    };
  }, [rows, userId, workspaceId, showingTrash, refs, local]);

  // Opening a thread or block from its address, as an email's link does, reads what was told about it until then.
  // Each only once, and never one already read here: told of again (a reply edited to mention them), it is news.
  const arrived = useMemo(() => ({ at: Date.now(), seen: new Set<string>() }), [path, hash]);
  useEffect(() => {
    const target = targetOf(hash);
    if (rows === null || selected === null || target === null) return;
    const here = notifications.filter((n) => n.pageId === selected && (target.kind === "thread" ? n.threadId === target.id : n.threadId === null && n.blockId === target.id) && !(Date.parse(n.createdAt) > arrived.at) && !arrived.seen.has(n.id));
    for (const n of here) arrived.seen.add(n.id);
    const unread = here.filter((n) => !n.read);
    if (unread.length === 0) return;
    // Not written: tried again when the notifications next change.
    void rows.notificationWrites.mark(unread.map((n) => n.id), true).catch(() => unread.forEach((n) => arrived.seen.delete(n.id)));
  }, [rows, selected, hash, notifications, arrived]);

  // An installed app's storage is asked to be kept once someone is signed in to it: the browser decides.
  useEffect(() => {
    if (ready && device?.installed === true) void device.keep();
  }, [ready, device, device?.installed]);

  // Whose rows hold changes not yet uploaded, noted as they change (M7 PR 6d): a session that ends while the app is
  // closed, and a sign-in by someone else, keep those rows.
  useEffect(() => {
    if (rows === null || userId === null || local === undefined) return;
    let live = true;
    const note = () =>
      void rows.unsent().then(
        (n) => live && local.markRowsUnsent(userId, n > 0),
        () => {},
      );
    note();
    const off = rows.onChange(note);
    return () => {
      live = false;
      off();
    };
  }, [rows, userId, local]);

  // What hasn't reached the server, while the device's screen or the notice of a new version shows it (M1b PR 1).
  const updated = deviceState?.update === true;
  const watchingUnsent = path === DEVICE_PATH || updated;
  const [waitingHere, setWaitingHere] = useState<{ changes: number; first: Unsaved[]; texts: string[] } | null>(null);
  useEffect(() => {
    setWaitingHere(null);
    if (rows === null || userId === null || !watchingUnsent) return;
    let live = true;
    let last = "";
    const read = () =>
      void Promise.all([rows.unsent(), rows.waiting()]).then(
        ([changes, first]) => {
          if (!live) return;
          const next = { changes, first, texts: unsentPagesOf(local, userId) };
          // The same answer draws nothing: this looks every few seconds, for as long as the notice is left there.
          const now = JSON.stringify(next);
          if (now === last) return;
          last = now;
          setWaitingHere(next);
        },
        () => {},
      );
    read();
    const off = rows.onChange(read);
    const timer = setInterval(read, WAITING_MS);
    return () => {
      live = false;
      off();
      clearInterval(timer);
    };
  }, [rows, userId, local, watchingUnsent]);

  // The plan's member cap, while the members screen is open, for the seats left (M7 PR 1): null until it's answered,
  // undefined when it can't be, as offline.
  const [seatsInfo, setSeatsInfo] = useState<{ plan: string; cap: number | null } | null | undefined>(null);
  // Whether the members screen has waited long enough for what comes above its buttons, and shows them without it.
  const [waitedEnough, setWaitedEnough] = useState(false);
  const onMembers = path === MEMBERS_PATH;
  const managing = role === "owner" || role === "admin";
  useEffect(() => {
    setSeatsInfo(null);
    setWaitedEnough(false);
    if (!onMembers || workspaceId === null || !managing) return;
    // The first of an answer, a failure and the wait's end is kept: an answer after that would move the buttons.
    let live = true;
    const settle = (seats: { plan: string; cap: number | null } | undefined) => {
      if (live) setSeatsInfo(seats);
      live = false;
    };
    api
      .plan()
      .then((p) => settle({ plan: p.name, cap: p.limits.memberCap }))
      .catch(() => settle(undefined));
    const timer = setTimeout(() => {
      settle(undefined);
      setWaitedEnough(true);
    }, MEMBERS_WAIT_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `api` is made again on every render; the workspace and screen decide.
  }, [onMembers, workspaceId, managing]);
  // One's own row is always among the members, so none means they haven't arrived.
  const membersWaiting = !waitedEnough && (members.length === 0 || seatsInfo === null);
  // Someone joining or leaving moves every button under the list, with the seats counted from it, and a link made or
  // revoked moves those of a removal being confirmed: neither while something on the screen is pressed. What is held is
  // its own workspace's only. The plan's answer and the wait's end add what comes under the list, so they move nothing.
  const membersArea = useRef<HTMLDivElement>(null);
  const liveMembers = [workspaceId, members, workspaceLinks] as const;
  const heldMembers = useStill(liveMembers, membersArea);
  const [, shownMembers, shownLinks] = heldMembers[0] === workspaceId ? heldMembers : liveMembers;
  // A link revoked, or passed on, during the press is on the screen still: asking to keep it would refuse the removal.
  const stillKept = (keep: readonly string[]) =>
    keep.filter((id) => {
      const now = workspaceLinks?.find((l) => l.id === id);
      return now !== undefined && now.revokedAt === null && now.createdBy === shownLinks?.find((l) => l.id === id)?.createdBy;
    });

  // The workspace's links and switch, while the links or members screen is open (M2 PR 12d).
  const linksScreen = path === LINKS_PATH || path === MEMBERS_PATH;
  useEffect(() => {
    setWorkspaceLinks(null);
    if (rows === null || workspaceId === null || !linksScreen) return;
    let live = true;
    const read = () =>
      void Promise.all([rows.workspaceLinks(workspaceId), rows.linksEnabled(workspaceId)]).then(
        ([found, enabled]) => {
          if (!live) return;
          setWorkspaceLinks(found);
          setWorkspaceLinksOn(enabled);
        },
        () => {
          if (live) setError("Can't read the workspace's links. Reload the page to try again.");
        },
      );
    read();
    const off = rows.onChange(read);
    return () => {
      live = false;
      off();
    };
  }, [rows, workspaceId, linksScreen]);

  // The open share dialog's shares and links, read again whenever PowerSync changes the rows.
  useEffect(() => {
    setShares([]);
    setLinks([]);
    if (rows === null || sharing === null || workspaceId === null) return;
    let live = true;
    const read = () =>
      void Promise.all([rows.shares(sharing), rows.links(sharing), rows.linksEnabled(workspaceId)]).then(
        ([found, linked, enabled]) => {
          if (!live) return;
          setShares(found);
          setLinks(linked);
          setLinksEnabled(enabled);
        },
        () => {
          if (live) setError("Can't read who this page is shared with. Reload the page to try again.");
        },
      );
    read();
    const off = rows.onChange(read);
    return () => {
      live = false;
      off();
    };
  }, [rows, sharing, workspaceId]);

  // The open page, when it is a database's row, read again whenever PowerSync changes the rows (M3 PR 3).
  const inSidebar = selected !== null && (pages.some((p) => p.id === selected) || privatePages.some((p) => p.id === selected));
  useEffect(() => {
    setOpenRow(undefined);
    if (rows === null || selected === null || inSidebar) return;
    let live = true;
    const read = () =>
      void Promise.all([rows.rowPage(selected), rows.creating()]).then(
        ([found, made]) => {
          if (!live) return;
          setOpenRow(found);
          setRowIsNew(made.has(selected));
        },
        () => {
          if (live) setError("Can't read this row. Reload the page to try again.");
        },
      );
    read();
    const off = rows.onChange(read);
    return () => {
      live = false;
      off();
    };
  }, [rows, selected, inSidebar]);

  // The database open, or the one the open row is in.
  const selectedPage = selected === null ? undefined : (pages.find((p) => p.id === selected) ?? privatePages.find((p) => p.id === selected));
  // A copy that has arrived is a page like any other: if it goes later, it's "not found", not still "Opening…".
  const copyArrived = arriving !== null && selectedPage?.id === arriving;
  useEffect(() => {
    if (copyArrived) setArriving(null);
  }, [copyArrived]);
  const databaseId = selectedPage?.kind === "database" ? selectedPage.id : (openRow?.parentId ?? null);
  useEffect(() => {
    setDatabase(null);
    if (rows === null || databaseId === null) return;
    let live = true;
    const read = () =>
      void rows.database(databaseId).then(
        (found) => {
          if (live) setDatabase(found);
        },
        () => {
          if (live) setError("Can't read this database. Reload the page to try again.");
        },
      );
    read();
    const off = rows.onChange(read);
    return () => {
      live = false;
      off();
    };
  }, [rows, databaseId]);

  // What the open move dialog depends on, read again whenever PowerSync changes the rows.
  const [subtreeFailed, setSubtreeFailed] = useState(false);
  useEffect(() => {
    setSubtree(null);
    setSubtreeFailed(false);
    if (rows === null || moving === null) return;
    let live = true;
    const read = () =>
      void rows.subtree(moving).then(
        (found) => {
          if (live) setSubtree(found);
        },
        () => {
          if (!live) return;
          setSubtreeFailed(true);
          setError("Can't read the pages inside this one. Reload the page to try again.");
        },
      );
    read();
    const off = rows.onChange(read);
    return () => {
      live = false;
      off();
    };
  }, [rows, moving]);

  // The dialog waits for that read. One that doesn't answer mustn't look like a Move that does nothing (decision 0134).
  const waitingToMove = moving !== null && subtree === null && !subtreeFailed;
  const [moveSlow, setMoveSlow] = useState(false);
  useEffect(() => {
    setMoveSlow(false);
    if (!waitingToMove) return;
    const timer = setTimeout(() => setMoveSlow(true), MOVE_SLOW_MS);
    return () => clearTimeout(timer);
  }, [waitingToMove, moving]);

  const act = (work: () => Promise<void>) => () => {
    setError(null);
    work().catch(fail);
  };
  // Writes go to the device and queue for the server; they work offline.
  // What a person makes here opens ready for its name (decision 0124). The page takes the keyboard as it's drawn, once:
  // opened again later, it leaves the keyboard alone.
  const justMade = useRef<string | null>(null);
  const openMade = (id: string) => {
    justMade.current = id;
    // Closed with the page's opening, not after it: a page behind the open drawer can't take the keyboard.
    setDrawer(null);
    navigate(pagePath(id));
  };
  // Until then the button pressed would have it, and the space in a name typed at once would press it again.
  const letGo = () => document.activeElement instanceof HTMLButtonElement && document.activeElement.blur();
  const newPage = (parentId: string | null, section: Section = "workspace") =>
    act(async () => {
      if (rows === null || workspaceId === null) return;
      letGo();
      openMade(await rows.writes.create(workspaceId, parentId, section));
    });
  const newDatabase = (parentId: string | null, section: Section = "workspace") =>
    act(async () => {
      if (rows === null || workspaceId === null) return;
      letGo();
      openMade(await rows.databaseWrites.create(workspaceId, parentId, section));
    });
  // Only rows go in a database: a page there is refused by the server.
  const newRow = (databaseId: string) =>
    act(async () => {
      if (rows === null) return;
      letGo();
      openMade(await rows.databaseWrites.addRow(databaseId));
    });
  const newInside = (page: Page) => (page.kind === "database" ? newRow(page.id) : newPage(page.id));
  // The page or row moved to the trash last, while its notice offers it back; `from`: the page it was open at, to open
  // again. Private or not, it belongs to the workspace it was in.
  const [trashed, setTrashed] = useState<{ id: string; title: string; from: string | null } | null>(null);
  useEffect(() => setTrashed(null), [workspaceId]);
  // When this person last moved a page to the trash. The page that opens next has the same button in the same place, and the
  // second press of a double-click mustn't take that page too.
  const trashedAt = useRef(-Infinity);
  const pathNow = useRef(path);
  pathNow.current = path;
  // Words typed for pages that haven't opened yet, by page.
  const earlyTexts = useRef(new Map<string, string>());
  // The pages put back since the app opened, with when each had gone: the trash leaves out what comes back with them.
  const [restored, setRestored] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  // Those deleted for good since: gone from the trash at once, before the device's rows are.
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  // The trash asks before it deletes: on a phone, over the whole screen.
  const [trashAsking, setTrashAsking] = useState(false);
  // Typing changes no row, so what the page is called is kept as its words are marked, for when it's gone.
  const markWaiting = (page: { id: string; title: string }) => (name: string, unsent: boolean) => {
    if (unsent) waitingTitles.current.set(page.id, page.title);
    local?.markUnsent(name, unsent);
  };
  const forgetDeleted = (ids: readonly string[]) => {
    setDeleted((all) => new Set([...all, ...ids]));
    // It may be the page the notice offers back, or hold it.
    setTrashed(null);
  };
  const bringBack = async (id: string) => {
    const gone = (await rows?.writes.restore(id)) ?? null;
    // Until the server has the restore, `restoring` holds it. Every time is kept: trashed and put back again before the
    // first restore has come back, what is inside still has the time it went first.
    if (gone !== null) setRestored((all) => new Map(all).set(id, new Set([...(all.get(id) ?? []), gone])));
  };
  const undoTrash = () => {
    if (trashed === null) return;
    const { id, from } = trashed;
    act(async () => {
      await bringBack(id);
      setTrashed(null);
      if (from !== null) navigate(from);
    })();
  };
  // Opens another of this account's workspaces, from the device's rows; the next load opens it again.
  const switchTo = (id: string) => {
    const to = workspaces.find((w) => w.id === id);
    if (to !== undefined) openWorkspace(to);
  };
  // One just made isn't in the device's rows yet: "Loading pages…" until it is. The server made it, so an app opened
  // offline is `online` again.
  const openWorkspace = (to: { id: string; name: string; role: Role }, online = false) => {
    if (load.state !== "ready" || to.id === load.me.workspace.id) return;
    setError(null);
    // Nothing of the last workspace shows while this one's rows are read.
    setPages([]);
    setPrivatePages([]);
    setMembers([]);
    setNotifications([]);
    setElsewhere(ELSEWHERE_DEFAULT);
    setFavorites([]);
    setTrash(null);
    setMember(true);
    setSynced(false);
    api.useWorkspace(to.id, userId);
    local?.rememberWorkspace(load.me.user.id, to.id);
    const { offline, ...rest } = load;
    setLoad({ ...rest, ...(offline === true && !online ? { offline } : {}), me: { ...load.me, workspace: { id: to.id, name: to.name } }, role: to.role });
    navigate("/");
  };
  const canMake = features.includes("workspaces");
  const startMaking = () => {
    // One asked for without an answer turned out to have been made: this is another.
    if (workspaces.some((w) => w.id === workspacePending.current)) workspacePending.current = null;
    makingBusy.current = false;
    setMaking(true);
  };
  // Another page opened behind it closes it, as it does the other dialogs, unless it's waiting for its answer.
  useLayoutEffect(() => {
    if (!makingBusy.current) setMaking(false);
  }, [path]);
  const again = () => {
    setLoad({ state: "loading" });
    setAttempt((n) => n + 1);
  };
  const restore = async (id: string): Promise<boolean> => {
    setError(null);
    try {
      await bringBack(id);
    } catch (e) {
      fail(e);
      return false;
    }
    setTrashed((t) => (t?.id === id ? null : t));
    return true;
  };
  const dismiss = (id: string) => act(async () => void (await rows?.dismiss(id)));
  const unsentTitle = (id: string) => [...pages, ...privatePages].find((p) => p.id === id)?.title.trim() || "a page";
  // Search (M1b PR 2): open with its button, or Ctrl+K or Cmd+K anywhere, the editor included. The rows of databases are
  // read as it opens; until then their titles aren't searched. Null while it's closed.
  const [searching, setSearching] = useState<{ rows: RowTitle[] } | null>(null);
  const searchFrom = useRef<HTMLElement | null>(null);
  // Phones (M1b plan, "Phones"): the page list is a drawer over the page. Null leaves it to where the reader is: open
  // where nothing else is shown, closed on a page. Every move to another place hands it back to that.
  const narrow = useNarrow();
  const [drawer, setDrawer] = useState<boolean | null>(null);
  // Whether the open page shows its comments or history over the screen, as it tells.
  const [sheetUp, setSheetUp] = useState(false);
  /** Chat (M6 PR 2c): a panel beside the page, or a sheet over it on a phone. */
  const [chatOpen, setChatOpen] = useState(false);
  /** Once opened, the panel stays, hidden when closed, so its conversation lasts as long as the tab. */
  const [chatKept, setChatKept] = useState(false);
  /** Whether chat is writing an answer, for the Chat button, or a phone's button to the page list, to show while the panel is closed. */
  const [chatWorking, setChatWorking] = useState(false);
  const chatAway = chatWorking && !chatOpen;
  useEffect(() => {
    if (chatOpen) setChatKept(true);
  }, [chatOpen]);
  const drawerButton = useRef<HTMLButtonElement>(null);
  const chatButton = useRef<HTMLButtonElement>(null);
  /** Closes chat, giving the focus back to what opened it: the Chat button, or on a phone the button to the page list. */
  const closeChat = () => {
    setChatOpen(false);
    requestAnimationFrame(() => (narrow ? drawerButton : chatButton).current?.focus({ preventScroll: true }));
  };
  useLayoutEffect(() => setDrawer(null), [path, workspaceId, narrow]);
  // Opened by its button, it takes the keyboard; closed, it gives it back to the button.
  useEffect(() => {
    if (drawer === true) sidebar.current?.focus();
    if (drawer === false) drawerButton.current?.focus();
  }, [drawer]);
  // Whatever closes the drawer under the keyboard (a link followed in it, search or the picker opened from it, a
  // window narrowed) leaves the keyboard nowhere: give it to what's in front, once the change has been drawn.
  const searchShown = searching !== null;
  useEffect(() => {
    if (!narrow) return;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement !== null && document.activeElement !== document.body) return;
      if (sidebar.current?.classList.contains("open") === true) sidebar.current.focus();
      else drawerButton.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [narrow, drawer, path, searchShown, picking, sharing, moving, making]);
  const openSearch = useCallback(() => {
    if (workspaceId === null) return;
    // Search opens over the page, which an open drawer would leave out of reach.
    setDrawer(null);
    if (!(document.activeElement instanceof HTMLInputElement && document.activeElement.type === "search")) searchFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSearching((now) => now ?? { rows: [] });
    rows
      ?.rowTitles(workspaceId)
      .then((found) => setSearching((now) => (now === null ? null : { rows: found })))
      .catch(() => {});
  }, [rows, workspaceId]);
  const searchServer = useCallback((query: string, signal: AbortSignal) => api.search(query, signal), [api]);
  const linkTitle = useCallback((pageId: string, url: string) => api.linkPreview(pageId, url), [api]);
  const closeSearch = useCallback(() => {
    setSearching(null);
    searchFrom.current?.focus();
  }, []);
  useEffect(() => {
    if (!ready) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === "k" || e.code === "KeyK")) {
        e.preventDefault();
        openSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ready, openSearch]);
  useLayoutEffect(() => setSearching(null), [workspaceId]);
  // The pages opened last, for search before anything is typed: only those that opened.
  useEffect(() => {
    if (userId === null || workspaceId === null || selected === null) return;
    if (pages.some((p) => p.id === selected) || privatePages.some((p) => p.id === selected) || openRow?.id === selected) local?.rememberRecent?.(userId, workspaceId, selected);
  }, [local, userId, workspaceId, selected, pages, privatePages, openRow]);

  // The workspace opens on a page, not on nothing (decision 0124): what was open last on this device, or the first page.
  // On a phone it opens on the page list. Once each time the reader arrives with no page, and never over a picker.
  // As it's drawn, not after: a click on something else in between would be answered, then undone by this.
  const landed = useRef(false);
  useLayoutEffect(() => {
    if (path !== "/") {
      landed.current = false;
      return;
    }
    // A phone turned on its side is still on its page list.
    if (narrow) landed.current = true;
    if (landed.current || starting || picking || userId === null || workspaceId === null || local?.recent === undefined) return;
    const gone = trashed?.id ?? null;
    const to = landingPage(local.recent(userId, workspaceId), without(pages, gone), without(privatePages, gone), synced);
    if (to === null) return;
    landed.current = true;
    // In the place of the bare address, so Back doesn't stop there.
    navigate(pagePath(to), { replace: true });
  }, [path, narrow, starting, picking, userId, workspaceId, local, pages, privatePages, synced, trashed]);

  // Changes still waiting to upload would go with the device's rows, so signing out asks first.
  const signOut = act(async () => {
    if (load.state === "ready") {
      const changes = (await rows?.unsent()) ?? 0;
      const unsentPages = unsentPagesOf(local, load.me.user.id).map(unsentTitle);
      if (changes > 0 || unsentPages.length > 0) return setUnsent({ changes, pages: unsentPages });
    }
    // Nothing is open at the terms, so what waits is known only from what was noted.
    if (load.state === "terms" && waitingAtTerms(load.userId) > 0) return setUnsent({ changes: null, pages: [] });
    await finishSignOut();
  });
  const signOutAnyway = act(async () => {
    setUnsent(null);
    await finishSignOut();
  });
  const accountEmail = async () => (await api.account()).user.email;
  const waitingAtTerms = (id: string) => (local === undefined ? 0 : Number(local.unsentRows().has(id)) + unsentPagesOf(local, id).length);
  const unsentCount = async () => (load.state === "ready" ? ((await rows?.unsent()) ?? 0) + unsentPagesOf(local, load.me.user.id).length : load.state === "terms" ? waitingAtTerms(load.userId) : 0);
  /** Who is leaving, if the app knows: noted as it's asked, so that a sign-out or deletion cut short is finished later. */
  const leaving = load.state === "ready" ? load.me.user.id : load.state === "terms" ? load.userId : null;
  const leave = async <T,>(ask: () => Promise<T>, gone: (e: unknown) => boolean = () => false): Promise<T> => {
    leavingNow.current = true;
    if (leaving !== null) local?.markDiscard(leaving, true);
    try {
      return await ask();
    } catch (e) {
      if (!gone(e)) leavingNow.current = false;
      if (leaving !== null && !gone(e)) local?.markDiscard(leaving, false);
      throw e;
    }
  };
  // Where you're signed in (M7 PR 6b), then deleting the account (M7 PR 4): shown together wherever the account is.
  const deleteAccount = (
    <>
      <Sessions list={api.sessions} end={api.endSession} endOthers={api.endOtherSessions} />
      <DeleteAccount plan={api.accountDeletion} remove={() => leave(api.deleteAccount)} email={accountEmail} requestCode={api.requestCode} signIn={api.signIn} done={() => finishSignOut(true)} unsent={unsentCount} />
    </>
  );
  /**
   * `accountGone`: the account was just deleted (M7 PR 4), so whatever the server says of signing out, the device is
   * cleared. A server that can't be reached is told later (M7 PR 6d): the API notes it before anything is cleared, and
   * sends it before anything else uses the session.
   */
  const finishSignOut = async (accountGone = false) => {
    let waiting = false;
    // Already signed out on the server: carry on and clear the device.
    const gone = (e: unknown) => accountGone || (e instanceof ApiError && e.status === 401);
    try {
      waiting = (await leave(api.signOut, gone)) === "pending";
    } catch (e) {
      if (!gone(e)) throw e;
    }
    setSignOutWaiting(waiting);
    // Nothing of this person's rows or pages stays on the device after they sign out. Once the account is gone there's
    // nothing to come back to, so a failure here still ends on the sign-in screen.
    try {
      if (load.state === "ready") {
        await rows?.clear();
        setRows(null);
        if (local !== undefined) await purgeCopies(local, ofUser(load.me.user.id));
      }
      // Asked for the terms and declined (decision 0107): nothing opened, but what this device kept from earlier visits
      // goes as at any sign-out; their rows go with the sweep below.
      if (load.state === "terms" && local !== undefined) await purgeCopies(local, ofUser(load.userId));
    } catch (e) {
      if (!accountGone) {
        leavingNow.current = false;
        throw e;
      }
      setRows(null);
    }
    await clearAttachmentCache().catch(() => {});
    api.useWorkspace(null);
    // Chosen, so nothing of theirs is kept for later.
    signedOut(leaving, false, false);
    leavingNow.current = false;
  };

  if (load.state === "loading") return <main className="page">Loading…</main>;
  // Tried without "Loading…" in between, so the screen holds still.
  if (load.state === "failed") return <CantOpen failure={load.failure} again={() => setAttempt((n) => n + 1)} />;
  if (load.state === "signed-out") {
    return (
      <>
      <TabTitle what="Sign in" />
      <SignIn
        api={api}
        title="Sign in"
        next="workspace"
        returned={signInError}
        intro={
          <>
            {signOutWaiting ? (
              <p role="status" className="notice">
                {SIGN_OUT_PENDING_TEXT}
              </p>
            ) : null}
            <p>Enter your email address, and we'll send you a code to sign in with. New here? Open the invite link you were sent.</p>
          </>
        }
        onSignedIn={again}
      />
      </>
    );
  }
  if (load.state === "terms") {
    return (
      <TermsGate
        email={load.email}
        accept={(version) => api.acceptTerms(version)}
        accepted={again}
        signOut={signOut}
      >
        {unsent === null ? null : <SignOutQuestion unsent={unsent} stay={() => setUnsent(null)} signOut={signOutAnyway} />}
        {/* Someone who won't accept can still delete their account (decision 0107). */}
        {deleteAccount}
      </TermsGate>
    );
  }
  if (load.state === "no-workspace") {
    return (
      <main className="page narrow">
        <h1>No workspace yet</h1>
        <p>
          You're signed in as <strong>{load.email}</strong>, but you aren't in a workspace. Open an invite link to join one{canMake ? ", or make your own" : ""}.
        </p>
        {canMake ? (
          <NewWorkspace
            make={api.makeWorkspace}
            pending={workspacePending}
            nameless={load.name === null}
            made={({ workspace }) => {
              madeHere.current.add(workspace.id);
              local?.rememberWorkspace(load.userId, workspace.id);
              again();
            }}
            terms={again}
          />
        ) : null}
        <button type="button" className="link" onClick={signOut}>
          Sign out
        </button>
        {/* Someone in no workspace can still delete their account (M7 PR 4). */}
        {deleteAccount}
        {error === null ? null : (
          <p className="problem" role="alert">
            {error}
          </p>
        )}
      </main>
    );
  }
  // Room under it for the notice of a new version, which only a phone's workspace screen has over its dialogs.
  const noticeUp = device !== undefined && updated && narrow && member;
  const makeDialog = making ? (
    <div className={noticeUp ? "notice-up" : undefined}>
      <NewWorkspaceDialog
        make={api.makeWorkspace}
        pending={workspacePending}
        made={({ workspace, role: mine }) => {
          madeHere.current.add(workspace.id);
          setMaking(false);
          openWorkspace({ ...workspace, role: mine }, true);
        }}
        terms={() => {
          setMaking(false);
          again();
        }}
        onBusy={(on) => void (makingBusy.current = on)}
        onClose={() => setMaking(false)}
      />
    </div>
  ) : null;
  // The dialog is in the same place on every screen it can be over, so it keeps what was typed, and opens the workspace
  // it's waiting for, when the screen behind it changes: someone is taken out of the workspace, or rows that reach the
  // device late show one they had just left (decision 0136).
  const withDialog = (screen: ReactNode) => (
    <>
      {screen}
      {makeDialog}
    </>
  );
  if (!member) {
    // The rows no longer hold this workspace, so every one they list is another.
    const others = workspaces;
    return withDialog(
      <main className="page narrow">
        <h1>No longer in {load.me.workspace.name}</h1>
        <p>You aren't a member of this workspace any more, so its pages have been removed from this device.</p>
        {others.length === 0 ? null : (
          <ul className="workspaces" aria-label="Your other workspaces">
            {others.map((w) => (
              <li key={w.id}>
                <button type="button" onClick={() => switchTo(w.id)}>
                  Open {workspaceName(w)}
                </button>
              </li>
            ))}
          </ul>
        )}
        {canMake ? (
          <p>
            <button type="button" onClick={startMaking}>
              New workspace…
            </button>
          </p>
        ) : null}
        <button type="button" className="link" onClick={signOut}>
          Sign out
        </button>
        {unsent === null ? null : <SignOutQuestion over unsent={unsent} stay={() => setUnsent(null)} signOut={signOutAnyway} />}
        {/* Often their only workspace was just deleted, so they may want the account gone too (M7 PR 4). */}
        {deleteAccount}
      </main>,
    );
  }

  // Members and above edit every workspace page; a guest only those shared with them to edit, through their own rows.
  const guest = load.role === "guest";
  const writer = !guest;
  // A database's rows aren't guest rows (M3 PR 6a): a guest edits the open row if they may edit its database.
  const canEdit = (id: string) => writer || editable.has(id) || (openRow !== null && openRow !== undefined && openRow.id === id && editable.has(openRow.parentId));
  const openPrivate = selected === null ? undefined : (privatePages.find((p) => p.id === selected) ?? (openRow?.private === true ? openRow : undefined));
  const open: Page | undefined = selected === null ? undefined : (pages.find((p) => p.id === selected) ?? openPrivate ?? openRow ?? undefined);
  const people = members.map((m) => ({ id: m.userId, name: m.name }));
  const databaseBody = (page: Page): ReactNode =>
    database === null || database.id !== page.id ? (
      <p className="empty">Opening the database…</p>
    ) : (
      <DatabaseView
        key={database.id}
        data={database}
        people={people}
        editable={canEdit(page.id)}
        writes={rows!.databaseWrites}
        renameRow={(id, title) => rows!.writes.rename(id, title)}
        trashRow={async (id) => {
          const title = database.rows.find((r) => r.id === id)?.title ?? "";
          await rows!.writes.trash(id);
          setTrashed({ id, title: title.trim() === "" ? "Untitled" : title, from: null });
        }}
        openRow={(id) => navigate(pagePath(id))}
        loadDatabases={() => rows!.databases(database.workspaceId, database.scope)}
        onError={fail}
      />
    );
  // With a page out of the trash come the pages inside it, and a database's rows.
  const comingBack = (page: Page): boolean => {
    const parents = new Map([...pages, ...privatePages].map((p) => [p.id, p.parentId]));
    for (let at: string | null = page.id, n = 0; at !== null && n < 100; n++) {
      if (restoring.has(at)) return true;
      at = parents.get(at) ?? (at === page.id ? page.parentId : null);
    }
    return false;
  };
  /** The pages it's in, outermost first; a row's last one is its database. */
  const stepsTo = (page: Page): PathStep[] => pagesAbove([...pages, ...privatePages], page.parentId);
  const waiting = selected !== null && open === undefined && (!synced || selected === arriving || (!inSidebar && openRow === undefined));
  // Where a new page can go: the workspace, Private, or inside the open page when the person can add to it.
  const templatePlaces: Place[] = [
    { destination: "top", label: "The workspace" },
    { destination: "private", label: "Private (only you)" },
    ...(selectedPage !== undefined && selectedPage.kind === undefined && selectedPage.trashedAt === null && canEdit(selectedPage.id)
      ? [{ destination: "page" as const, parentId: selectedPage.id, label: `Inside “${pageTitle(selectedPage)}”` }]
      : []),
  ];
  const picker = (onClose?: () => void) => (
    <TemplatePicker
      // A picker of its own per workspace: one left busy or failed in another workspace doesn't carry over.
      key={workspaceId}
      pending={templatePending}
      places={templatePlaces}
      copy={(request) => api.copyTemplate(request)}
      blank={(place) => {
        setPicking(false);
        newPage(place.parentId ?? null, place.destination === "private" ? "private" : "workspace")();
      }}
      opened={(id) => {
        setArriving(id);
        navigate(pagePath(id));
      }}
      {...(load.offline === true ? { online: false } : {})}
      {...(onClose === undefined ? {} : { onClose })}
    />
  );
  const manager = load.role === "owner" || load.role === "admin";
  const showingMembers = path === MEMBERS_PATH;
  const showingAi = path === AI_PATH;
  const showingPlan = path === PLAN_PATH;
  const showingTokens = path === TOKENS_PATH;
  const showingLinks = path === LINKS_PATH;
  const showingImport = path === IMPORT_PATH;
  const showingExport = path === EXPORT_PATH;
  const showingInbox = path === INBOX_PATH;
  const showingGeneral = path === SETTINGS_PATH;
  const showingDevice = path === DEVICE_PATH && device !== undefined;
  const unread = notifications.filter((n) => !n.read).length;
  // An empty workspace's members start with the templates in the page's place (M1b PR 4).
  const startHere = selected === null && writer && !picking && (starting || (synced && pages.length === 0 && privatePages.length === 0));
  const inSettings = isSettings(path) && (path !== DEVICE_PATH || showingDevice);
  const elsewhereShown = inSettings || showingInbox || showingTrash;
  // What the browser's tab says (decision 0131). The browser keeps it in its history, which signing out can't clear, so
  // a Private page isn't named there.
  const tab = showingInbox
    ? "Inbox"
    : showingTrash
      ? "Trash"
      : inSettings
        ? (SETTINGS.find((s) => s.path === path)?.name ?? null)
        : selected === null
          ? workspaceName(load.me.workspace)
          : open === undefined || waiting
            ? null
            : open === openPrivate
              ? `Private ${open.kind === "database" ? "database" : "page"}`
              : pageTitle(open);
  // Left closed until the first sync says whether the workspace has pages: opened before, it would close again under
  // the reader's finger once an empty workspace's templates take the page's place.
  const drawerOpen = narrow && (drawer ?? (synced && selected === null && !elsewhereShown && !startHere && !picking && searching === null));
  // A dialog over the whole screen on a phone: the page and its bar behind it are out of reach while it's up.
  // Shown exactly when they're drawn below: a Move whose page tree failed to load leaves nothing over the page.
  const moveShown = open !== undefined && moving === open.id && subtree !== null && canEdit(open.id);
  const shareShown = open !== undefined && sharing === open.id && open !== openPrivate && writer;
  const dialogUp = narrow && (trashAsking || (picking && writer) || moveShown || shareShown || making || unsent !== null);
  // What the closed drawer holds that the reader should know of on a page: said on its button.
  const drawerNews = [unread === 0 ? null : `${unread > 99 ? "99+" : unread} unread`, unsaved.length === 0 ? null : "couldn't save"].filter((n) => n !== null);
  const mark = (ids: string[], read: boolean) => act(async () => void (await rows?.notificationWrites.mark(ids, read)))();
  const nameOf = (userId: string) => members.find((m) => m.userId === userId)?.name;
  const titleOf = (id: string) => (pages.find((p) => p.id === id) ?? privatePages.find((p) => p.id === id) ?? trash?.find((p) => p.id === id))?.title;
  const waitingNow: Waiting | null = waitingHere === null ? null : { changes: waitingHere.changes, list: waitingHere.first.map((u) => describeUnsaved(u, titleOf, nameOf)), pages: waitingHere.texts.map(unsentTitle) };
  // What the reader was writing in a field is saved as the button takes the keyboard from it; that write goes first. Not
  // waited for without end: a long download can keep the rows busy.
  const reload = () => void Promise.race([rows === null ? null : rows.unsent().catch(() => null), new Promise((done) => setTimeout(done, RELOAD_MS))]).then(() => device?.reload());
  // Search's titles: the pages in the sidebar and the reader's Private ones, and the rows of the databases among them.
  const searchTitles = (rowTitles: readonly RowTitle[]): Titled[] => {
    const live = new Map([...pages, ...privatePages].map((p) => [p.id, p]));
    const titled: Titled[] = [...live.values()].map((p) => ({ id: p.id, title: p.title, icon: p.icon, ...(p.kind === undefined ? {} : { kind: p.kind }) }));
    for (const r of rowTitles) {
      const db = live.get(r.parentId);
      if (db?.kind === "database") titled.push({ id: r.id, title: r.title, icon: r.icon, kind: "row", where: db.title });
    }
    return titled;
  };
  // A switcher only when there is somewhere to switch to, and the current workspace is among the rows to show it.
  const here = workspaces.some((w) => w.id === load.me.workspace.id);
  const switcher = workspaces.length > 1 && here;
  const workspaceMenu: MenuItem[] = [
    { label: "Settings", icon: "settings", href: SETTINGS_PATH, onSelect: () => navigate(SETTINGS_PATH) },
    ...(manager ? [{ label: "Invite people", icon: "person", href: MEMBERS_PATH, onSelect: () => navigate(MEMBERS_PATH) } satisfies MenuItem] : []),
    ...(switcher ? workspaces.map((w) => ({ label: workspaceName(w), checked: w.id === load.me.workspace.id, group: "Workspaces", onSelect: () => switchTo(w.id) })) : []),
    ...(canMake ? [{ label: "New workspace…", icon: "plus", onSelect: startMaking } satisfies MenuItem] : []),
    { label: "Sign out", icon: "leave", apart: true, onSelect: signOut },
  ];
  // Shown where the reader is looking: in the drawer while it's open over the page.
  const trouble = error ?? (moveSlow ? "Move is still waiting for this device's copy of the workspace. If it doesn't open soon, reload the page." : null);
  const problem =
    trouble === null ? null : (
      <p className="problem" role="alert">
        {trouble}
      </p>
    );
  return withDialog(
    <div className={[noticeUp ? "workspace notice-up" : "workspace", chatOpen && !narrow ? "with-chat" : ""].join(" ").trim()}>
      <TabTitle what={tab} />
      <nav
        id="page-list"
        ref={sidebar}
        className={narrow ? (drawerOpen ? "sidebar drawer open" : "sidebar drawer") : "sidebar"}
        aria-label="Pages"
        tabIndex={narrow ? -1 : undefined}
        inert={narrow && !drawerOpen}
        onKeyDown={(e) => {
          if (drawerOpen && e.key === "Escape" && !e.defaultPrevented) setDrawer(false);
        }}
        // A link followed closes it, the page's own included, where nothing moves to close it.
        onClickCapture={(e) => {
          if (drawerOpen && e.target instanceof Element && e.target.closest("a[href]") !== null) setDrawer(null);
        }}
      >
        {narrow ? (
          <button type="button" className="drawer-close" aria-label="Close the page list" onClick={() => setDrawer(false)}>
            <Icon name="close" />
          </button>
        ) : null}
        <header>
          <Menu className="workspace-menu" items={workspaceMenu}>
            <strong>{workspaceName(load.me.workspace)}</strong>
            <Icon name="chevron" />
          </Menu>
          <span className="who">{load.me.user.name}</span>
          {load.offline === true ? (
            <span className="offline-note" role="note">
              Offline: showing the pages saved on this device.
            </span>
          ) : null}
        </header>
        {drawerOpen ? problem : null}
        <button type="button" className="search-button nav-row" onClick={openSearch} aria-keyshortcuts="Control+K Meta+K">
          <Icon name="search" />
          <span className="words">Search</span>
          <kbd aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        <a
          href={INBOX_PATH}
          className="inbox-link nav-row"
          aria-current={showingInbox ? "page" : undefined}
          onClick={(e) => {
            e.preventDefault();
            navigate(INBOX_PATH);
          }}
        >
          <Icon name="inbox" />
          <span className="words">Inbox</span>
          {unread === 0 ? null : (
            <span className="count">
              {unread > 99 ? "99+" : unread}
              <span className="visually-hidden"> unread</span>
            </span>
          )}
        </a>
        {guest || !chatOffered ? null : (
          <button
            type="button"
            className="chat-button nav-row"
            ref={chatButton}
            aria-expanded={chatOpen}
            onClick={() => {
              setChatOpen(!chatOpen);
              if (narrow) setDrawer(false);
            }}
          >
            <Icon name="chat" />
            <span className="words">Chat</span>
            {chatAway ? (
              <>
                <Dots />
                <span className="visually-hidden"> (working on an answer)</span>
              </>
            ) : null}
          </button>
        )}
        {listFor !== workspaceId ? null : (
          <>
            <Favorites
              favorites={listFavorites}
              selected={selected}
              hrefOf={pagePath}
              onOpen={(id) => navigate(pagePath(id))}
              onRemove={(id) => act(async () => void (await rows?.favoriteWrites.remove(load.me.user.id, id)))()}
              onMove={(id, by) => act(async () => void (await rows?.favoriteWrites.move(load.me.user.id, load.me.workspace.id, id, by)))()}
            />
            {guest ? (
              <section className="shared" aria-label="Shared with you">
                <h2>Shared with you</h2>
                {pages.length === 0 && (synced || load.offline === true) ? <p className="hint">Nothing in this workspace is shared with you yet.</p> : null}
              </section>
            ) : (
              <div className="pages-heading">
                <h2>Pages</h2>
                <Menu
                  align="end"
                  items={[
                    { label: "New page", icon: "page", onSelect: newPage(null) },
                    { label: "New database", icon: "table", onSelect: newDatabase(null) },
                    {
                      label: "From a template",
                      icon: "pages",
                      onSelect: () => {
                        setDrawer(null);
                        setPicking(true);
                      },
                    },
                  ]}
                >
                  <Icon name="plus" /> New
                </Menu>
              </div>
            )}
            <PageList nodes={pageTree(listPages)} selected={selected} navigate={navigate} onAdd={newInside} canAdd={canEdit} />
            {writer ? (
              <section className="private" aria-label="Private">
                <h2>
                  Private
                  <Menu
                    className="add"
                    label="New in Private"
                    align="end"
                    items={[
                      { label: "New private page", icon: "page", onSelect: newPage(null, "private") },
                      { label: "New private database", icon: "table", onSelect: newDatabase(null, "private") },
                    ]}
                  >
                    <Icon name="plus" />
                  </Menu>
                </h2>
                {listPrivate.length === 0 ? <p className="hint">Pages here are yours alone: nobody else in the workspace sees them.</p> : null}
                <PageList nodes={pageTree(listPrivate)} selected={selected} navigate={navigate} onAdd={newInside} />
              </section>
            ) : null}
          </>
        )}
        {deviceState?.install === "steps" && !showingDevice ? <InstallSteps onDismiss={() => device?.dismissSteps()} /> : null}
        <footer>
          <a
            href={TRASH_PATH}
            className="nav-row"
            aria-current={showingTrash ? "page" : undefined}
            onClick={(e) => {
              e.preventDefault();
              navigate(TRASH_PATH);
            }}
          >
            <Icon name="trash" />
            <span className="words">Trash</span>
          </a>
          {deviceState?.install === "button" ? (
            <button type="button" className="nav-row" onClick={act(async () => void (await device?.install()))}>
              <Icon name="download" />
              <span className="words">Install</span>
            </button>
          ) : null}
          <a
            href={SETTINGS_PATH}
            className="nav-row"
            aria-current={inSettings ? "page" : undefined}
            onClick={(e) => {
              e.preventDefault();
              navigate(SETTINGS_PATH);
            }}
          >
            <Icon name="settings" />
            <span className="words">Settings</span>
          </a>
        </footer>
        {unsaved.length === 0 ? null : (
          <section className="unsaved" aria-label="Couldn't save">
            <h2>Couldn't save</h2>
            <ul>
              {unsaved.map((u) => (
                <li key={u.id}>
                  <span>{describeUnsaved(u, titleOf, nameOf)}</span>
                  <span className="reason">{unsavedReason(u)}</span>
                  <UnsavedText text={unsavedText(u, nameOf)} />
                  <button type="button" className="link" onClick={dismiss(u.id)} aria-label={`Dismiss: ${describeUnsaved(u, titleOf, nameOf)}`}>
                    Dismiss
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </nav>
      {drawerOpen ? <div className="scrim" aria-hidden="true" onClick={() => setDrawer(false)} /> : null}
      {unsent === null ? null : <SignOutQuestion over unsent={unsent} stay={() => setUnsent(null)} signOut={signOutAnyway} />}
      {/* Outside the page, which an open drawer takes out of reach. */}
      {device === undefined ? null : <UpdateNotice ready={updated} waiting={waitingNow} onReload={reload} />}
      <main className="main" inert={drawerOpen || (narrow && chatOpen)}>
        {narrow ? (
          <div className="phone-bar" inert={sheetUp || dialogUp}>
            <button
              ref={drawerButton}
              type="button"
              className="drawer-button"
              aria-controls="page-list"
              aria-expanded={drawerOpen}
              aria-label={["Pages", ...drawerNews, ...(chatAway ? ["chat is working on an answer"] : [])].join(", ")}
              onClick={() => setDrawer(true)}
            >
              <span className="menu-icon" aria-hidden="true">
                <Icon name="menu" />{drawerNews.length === 0 ? null : <span className="news" />}
              </span>{" "}
              Pages
              {chatAway ? <Dots /> : null}
            </button>
          </div>
        ) : null}
        {searching === null ? null : (
          <SearchDialog
            titles={searchTitles(searching.rows)}
            recent={local?.recent?.(load.me.user.id, load.me.workspace.id) ?? []}
            offline={load.offline === true}
            search={searchServer}
            nameOf={(kind, id) => (kind === "user" ? (nameOf(id) ?? null) : (titleOf(id) ?? null))}
            onOpen={(id, blockId) => {
              setSearching(null);
              navigate(`${pagePath(id)}${hashOf(blockId === null ? null : { kind: "block", id: blockId })}`);
            }}
            onClose={closeSearch}
          />
        )}
        {drawerOpen ? null : problem}
        {mail === undefined ? null : <MailNotice status={mail} refresh={async () => (await api.account()).mail} />}
        {picking && writer ? picker(() => setPicking(false)) : null}
        {showingInbox ? (
          <Inbox
            notifications={notifications}
            nameOf={nameOf}
            onMark={mark}
            elsewhere={elsewhere}
            onElsewhere={(what, on) => act(async () => void (await rows?.notificationWrites.setElsewhere(load.me.user.id, load.me.workspace.id, what, on)))()}
            onOpen={(n) => {
              if (!n.read) mark([n.id], true);
              navigate(n.pageId === null ? (n.kind === "plan" ? PLAN_PATH : AI_PATH) : `${pagePath(n.pageId)}${hashOf(placeOf(n))}`);
            }}
          />
        ) : showingTrash ? (
          <TrashScreen
            key={load.me.workspace.id}
            lines={trash === null ? null : trashLines(trash, [...pages, ...privatePages], restoring, restored, deleted)}
            canRestore={(page) => canEdit(page.id)}
            restore={restore}
            canDelete={(page) => page.private || load.role === "owner" || load.role === "admin"}
            onAsking={setTrashAsking}
            deleting={{
              refused: async () => (rows === null ? 0 : (await rows.unsaved()).length),
              unsent: async () => (rows === null ? 0 : rows.unsent()),
              onChange: (listener) => rows?.onChange(listener) ?? (() => {}),
              look: api.lookAtTrashed,
              lookAll: api.lookAtTrash,
              remove: api.deleteForGood,
            }}
            onDeleted={forgetDeleted}
            hrefOf={pagePath}
            openPage={(id) => navigate(pagePath(id))}
          />
        ) : inSettings ? (
          <SettingsArea screens={settingsFor(load.role, device !== undefined)} path={path} narrow={narrow} navigate={navigate}>
            {showingDevice && deviceState !== null ? (
              <>
                <DevicePanel device={device} state={deviceState} waiting={waitingNow} offline={load.offline === true} />
                <section className="members sign-out" aria-labelledby="sign-out-here">
                  <h2 id="sign-out-here">Signing out</h2>
                  <p>What this device keeps for you is deleted from it. Everything already sent stays in the workspace.</p>
                  <button type="button" onClick={signOut}>
                    Sign out
                  </button>
                </section>
                {deleteAccount}
              </>
            ) : showingMembers ? (
              manager ? (
                <div ref={membersArea}>
                  <Members
                    workspaceName={load.me.workspace.name}
                    members={shownMembers}
                    me={{ id: load.me.user.id, role: load.role }}
                    onSetRole={(id, role, keep) => act(async () => void (await rows?.memberWrites.setRole(id, role, stillKept(keep))))()}
                    onRemove={(id, keep) => act(async () => void (await rows?.memberWrites.remove(id, stillKept(keep))))()}
                    links={shownLinks ?? []}
                    createInvite={(role) => api.createInvite(role)}
                    {...(seatsInfo == null ? {} : { seats: seatsInfo })}
                    waiting={membersWaiting}
                    {...(typeof navigator !== "undefined" && navigator.clipboard !== undefined ? { copy: (text: string) => navigator.clipboard.writeText(text) } : {})}
                  />
                  {/* Under the members and the seats left, so it waits for both, as inviting does. */}
                  {membersWaiting ? null : (
                    <SlackConnection
                      key={load.me.workspace.id}
                      workspaceName={load.me.workspace.name}
                      status={api.slack}
                      connectUrl={api.connectSlack}
                      disconnect={api.disconnectSlack}
                      outcome={slackOutcome}
                    />
                  )}
                </div>
              ) : (
                <p className="empty">Only the workspace's owners and admins manage its members.</p>
              )
            ) : showingAi ? (
              manager ? (
                <AiScreen
                  key={load.me.workspace.id}
                  workspaceName={load.me.workspace.name}
                  settings={api.aiSettings}
                  save={api.saveAiSettings}
                  check={api.checkAi}
                  saveKey={api.saveAiKey}
                  models={api.aiModels}
                  saveModel={api.saveAiModel}
                  forgetKey={api.forgetAiKey}
                  csv={api.aiUsageCsv}
                  changed={askAiStatus}
                >
                  <PrivateAi status={aiStatusHere} allow={allowPrivate} />
                </AiScreen>
              ) : writer ? (
                <MemberAi key={load.me.workspace.id} status={aiStatusHere} allow={allowPrivate} />
              ) : (
                <p className="empty">Guests don't have AI.</p>
              )
            ) : showingPlan ? (
              manager ? (
                <>
                  <PlanScreen key={load.me.workspace.id} workspaceName={load.me.workspace.name} plan={api.plan} checkout={api.checkout} portal={api.billingPortal} paid={backFromCheckout()} />
                  {load.role === "owner" ? <p className="hint">To delete the workspace, open General in Settings.</p> : null}
                </>
              ) : (
                <p className="empty">Only the workspace's owners and admins see its plan.</p>
              )
            ) : showingTokens ? (
              writer ? (
                <TokensScreen key={load.me.workspace.id} workspaceName={load.me.workspace.name} tokens={api.tokens} make={api.makeToken} revoke={api.revokeToken} activity={api.activity} />
              ) : (
                <p className="empty">Guests can't connect AI tools.</p>
              )
            ) : showingLinks ? (
              !manager ? (
                <p className="empty">Only the workspace's owners and admins manage its links. A page's own links are in its Share dialog.</p>
              ) : workspaceLinks === null ? (
                <p className="empty">Loading links…</p>
              ) : (
                <WorkspaceLinks
                  workspaceName={load.me.workspace.name}
                  links={workspaceLinks}
                  enabled={workspaceLinksOn}
                  onSwitch={(enabled) => act(async () => void (await rows?.workspaceWrites.setLinks(load.me.workspace.id, enabled)))()}
                  onRevoke={(id) => act(async () => void (await rows?.linkWrites.revoke(id)))()}
                  openPage={(id) => navigate(pagePath(id))}
                />
              )
            ) : showingImport ? (
              writer && load.offline !== true ? (
                <ImportScreen
                  imports={imports}
                  manager={manager}
                  invite={() => navigate(MEMBERS_PATH)}
                  places={[...pages.map((p) => ({ p, private: false })), ...privatePages.map((p) => ({ p, private: true }))]
                    .filter(({ p }) => p.kind === undefined && p.trashedAt === null)
                    .map(({ p, private: inPrivate }) => ({ id: p.id, title: pageTitle(p), private: inPrivate }))}
                  openPage={(id) => navigate(pagePath(id))}
                />
              ) : (
                <p className="empty">{guest ? "Only the workspace's members can import." : "Importing needs a connection to the server."}</p>
              )
            ) : showingExport ? (
              writer && load.offline !== true ? (
                <ExportScreen key={load.me.workspace.id} exports={exports} workspaceName={load.me.workspace.name} />
              ) : (
                <p className="empty">{guest ? "Only the workspace's members can export." : "Exporting needs a connection to the server."}</p>
              )
            ) : showingGeneral ? (
              <General
                key={`general:${load.me.workspace.id}`}
                workspaceName={load.me.workspace.name}
                role={load.role}
                // Only once the device holds its row: until then a new name would change nothing, and say nothing.
                rename={manager && here && rows !== null && features.includes("rename") ? (name) => rows.workspaceWrites.rename(load.me.workspace.id, name) : undefined}
              >
                {load.role === "owner" ? <DeleteWorkspace key={`delete:${load.me.workspace.id}`} workspaceName={load.me.workspace.name} remove={api.deleteWorkspace} /> : null}
              </General>
            ) : null}
          </SettingsArea>
        ) : startHere ? (
          // An empty workspace starts with the templates, a blank page first (M1b plan, "Templates").
          <>
            {pages.length === 0 && privatePages.length === 0 ? <p className="empty">No pages yet.</p> : null}
            {picker()}
          </>
        ) : selected === null ? (
          <p className="empty">
            {pages.length === 0
              ? synced || load.offline === true
                ? guest
                  ? "Nothing in this workspace is shared with you yet. Pages appear here once someone shares one."
                  : "No pages yet. Create one to start writing."
                : "Loading pages…"
              : guest
                ? "Pick a page shared with you."
                : "Pick a page, or create a new one."}
          </p>
        ) : waiting ? (
          <p className="empty">Opening…</p>
        ) : open === undefined ? (
          <p className="empty">This page isn't in the workspace. It may be in the trash, or deleted for good.</p>
        ) : (
          <PageView
            key={open.id}
            page={open}
            covered={dialogUp}
            onSheet={setSheetUp}
            connect={connect}
            refs={refs}
            writer={canEdit(open.id)}
            arriving={(open === openRow ? rowIsNew : creating.has(open.id)) ? "new" : comingBack(open) ? "restored" : null}
            made={justMade}
            earlyTexts={earlyTexts.current}
            private={open === openPrivate}
            section={open === openPrivate ? "Private" : guest ? "Shared with you" : "Pages"}
            steps={stepsTo(open)}
            target={targetOf(hash)}
            openPage={(id) => navigate(pagePath(id))}
            onNoAccess={(lost) => {
              if (rows === null) return;
              const told = lost ? rows.recordLost([{ pageId: open.id, title: open.title }]) : Promise.resolve();
              void told.then(() => reconcile(rows, local, load.me.user.id, waitingTitles.current)).catch(() => {});
            }}
            {...(local === undefined ? {} : { local: { name: localName(load.me.user.id, SCHEMA, open.id), open: local.open, mark: markWaiting(open), older: (name: string) => olderUnsent(local, load.me.user.id, name), unsent: (name: string) => local.unsentCopies().has(name) } })}
            {...(open.kind === "database" ? { body: databaseBody(open) } : {})}
            {...(rows === null || open.kind === "database"
              ? {}
              : {
                  comments: {
                    rows,
                    workspaceId: load.me.workspace.id,
                    me: load.me.user.id,
                    mayComment: writer || commentable.has(open.id),
                    synced,
                    moderator: open !== openPrivate && (load.role === "owner" || load.role === "admin"),
                    nameOf,
                    people: people.filter((p) => p.name !== null && p.name.trim() !== ""),
                    members,
                    guest,
                    onError: fail,
                  },
                })}
            {...(canEdit(open.id) && load.offline !== true ? { history: api } : {})}
            linkTitle={linkTitle}
            {...(open.kind === "database"
              ? {}
              : {
                  ai: {
                    status: canEdit(open.id) ? aiStatus : null,
                    ask: api.askInline,
                    allowPrivate: () => allowPrivate(true),
                    stale: askAiStatus,
                  },
                })}
            {...(open.kind === "row" && openRow !== null && openRow !== undefined
              ? {
                  above: (
                    <>
                      {database === null || database.id !== openRow.parentId ? null : (
                        <RowProperties rowId={open.id} data={database} people={people} editable={canEdit(open.id)} writes={rows!.databaseWrites} onError={fail} />
                      )}
                    </>
                  ),
                }
              : {})}
            {...(features.includes("favorites")
              ? {
                  favorite: {
                    on: favorites.some((f) => f.id === open.id),
                    set: (on: boolean) =>
                      act(async () => void (await (on ? rows?.favoriteWrites.add(load.me.user.id, load.me.workspace.id, open.id) : rows?.favoriteWrites.remove(load.me.user.id, open.id))))(),
                  },
                }
              : {})}
            {...(writer && open !== openPrivate && open.kind !== "row"
              ? {
                  onShare: () => {
                    setMoving(null);
                    setSharing(open.id);
                  },
                }
              : {})}
            {...(canEdit(open.id) && open.kind !== "row"
              ? {
                  onMove: () => {
                    setSharing(null);
                    setMoving(open.id);
                  },
                }
              : {})}
            onRename={(title) => act(async () => void (await rows?.writes.rename(open.id, title)))()}
            onTrash={act(async () => {
              if (performance.now() - trashedAt.current < DOUBLE_PRESS_MS) return;
              await rows?.writes.trash(open.id);
              trashedAt.current = performance.now();
              setTrashed({ id: open.id, title: pageTitle(open), from: pagePath(open.id) });
              // Gone elsewhere while it was being written, the reader stays there. A row's place is its database.
              if (pathNow.current === path) navigate(open.kind === "row" && openRow !== null && openRow !== undefined ? pagePath(openRow.parentId) : "/");
            })}
          />
        )}
        {open !== undefined && moveShown ? (
          <MoveDialog
            page={open}
            section={open === openPrivate ? "private" : "workspace"}
            pages={pages}
            privatePages={privatePages}
            below={new Set(subtree.map((p) => p.id))}
            notPrivate={
              subtree.every((p) => p.createdBy === load.me.user.id || creating.has(p.id))
                ? null
                : "only pages you made, with no pages others made inside them, can go there."
            }
            shares={subtree.reduce((n, p) => n + p.shares, 0)}
            onMove={(parentId, section) =>
              act(async () => {
                await rows?.writes.move(open.id, parentId, section);
                setMoving(null);
              })()
            }
            onClose={() => setMoving(null)}
            {...(guest ? { editable } : {})}
          />
        ) : null}
        {open !== undefined && shareShown ? (
          <ShareDialog
            pageTitle={open.title}
            workspaceName={load.me.workspace.name}
            shares={shares}
            members={members}
            manager={manager}
            onSet={(user, level) => act(async () => void (await rows?.shareWrites.set(open.id, user, level)))()}
            onRemove={(user) => act(async () => void (await rows?.shareWrites.remove(open.id, user)))()}
            onClose={() => setSharing(null)}
            links={
              <LinkSection
                links={links}
                enabled={linksEnabled}
                me={load.me.user.id}
                onMake={async (replacing) => {
                  if (rows === null) return null;
                  try {
                    setError(null);
                    const made = await rows.linkWrites.make(open.id, load.me.workspace.id, load.me.user.id, replacing);
                    return linkUrl(origin, made.token);
                  } catch (error) {
                    fail(error);
                    return null;
                  }
                }}
                onRevoke={(id) => act(async () => void (await rows?.linkWrites.revoke(id)))()}
              />
            }
          />
        ) : null}
      </main>
      {/* Always here: a screen reader reads out what is put in it, not a part of the page that arrives with its words. */}
      <div className="trashed-status" aria-live="polite">
        {trashed === null ? null : <TrashedNotice key={trashed.id} title={trashed.title} onUndo={undoTrash} onClose={() => setTrashed(null)} />}
      </div>
      {(chatOpen || chatKept) && !guest ? (
        <ChatPanel
          key={load.me.workspace.id}
          hidden={!chatOpen}
          status={aiStatus}
          pageId={open?.id ?? null}
          privatePage={open !== undefined && open === openPrivate}
          narrow={narrow}
          ask={api.askChat}
          apply={api.applyChat}
          allowPrivate={() => allowPrivate(true)}
          pageHref={pagePath}
          titleOf={(id) => [...pages, ...privatePages].find((p) => p.id === id)?.title}
          onOpenPage={(pageId) => {
            navigate(pagePath(pageId));
            if (narrow) setChatOpen(false);
          }}
          onClose={closeChat}
          onStale={askAiStatus}
          onWorking={setChatWorking}
        />
      ) : null}
    </div>,
  );
}

/** What a refused comment said, which is nowhere else now, to read and copy. */
function UnsavedText({ text }: { text: string | null }) {
  const [copied, setCopied] = useState<string | null>(null);
  if (text === null) return null;
  return (
    <>
      <blockquote>{text}</blockquote>
      {typeof navigator !== "undefined" && navigator.clipboard !== undefined ? (
        <button type="button" className="copy" onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied("Copied"), () => setCopied("Couldn't copy: select the text instead"))}>
          {copied ?? "Copy the text"}
        </button>
      ) : null}
    </>
  );
}

const workspaceName = (w: Pick<WorkspaceRow, "name">): string => (w.name.trim() === "" ? "Untitled workspace" : w.name);

/** `canAdd`: whether a page takes new pages inside it, or a database new rows, where `onAdd` is given; every page does unless it says. */
function PageList({
  nodes,
  selected,
  navigate,
  onAdd,
  canAdd = () => true,
}: {
  nodes: PageNode[];
  selected: string | null;
  navigate: (path: string) => void;
  onAdd?: (parent: Page) => () => void;
  canAdd?: (id: string) => boolean;
}) {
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
              {page.icon === null ? (
                page.kind === "database" ? (
                  <span className="icon" aria-hidden="true">
                    <Icon name="table" />
                  </span>
                ) : null
              ) : (
                <span className="icon">{page.icon}</span>
              )}
              {pageTitle(page)}
            </a>
            {onAdd === undefined || !canAdd(page.id) ? null : (
              <button type="button" className="add" aria-label={`${page.kind === "database" ? "New row in" : "New page inside"} ${pageTitle(page)}`} onClick={onAdd(page)}>
                <Icon name="plus" />
              </button>
            )}
          </span>
          <PageList nodes={children} selected={selected} navigate={navigate} canAdd={canAdd} {...(onAdd === undefined ? {} : { onAdd })} />
        </li>
      ))}
    </ul>
  );
}

/** As long as a slow double-click takes. */
const DOUBLE_PRESS_MS = 700;

/** `arriving`: the page was made, or taken out of the trash, on this device and the server doesn't know yet, so its body can't open. */
type PageViewProps = {
  page: Page;
  connect: Connect;
  refs: RefStore;
  writer: boolean;
  arriving: "new" | "restored" | null;
  /** The page just made here, which takes the keyboard for its name as it opens; emptied once it has. */
  made: { current: string | null };
  /** What was typed for pages not open yet, by page. */
  earlyTexts: Map<string, string>;
  /** In the reader's Private section. */
  private: boolean;
  /** Where it is: its part of the sidebar, and the pages it's in. */
  section: string;
  steps: readonly PathStep[];
  openPage: (id: string) => void;
  onNoAccess: (lost: boolean) => void;
  local?: LocalOption;
  /** Opens the share dialog; absent where this person can't share the page. */
  onShare?: () => void;
  /** Opens the move dialog; absent where this person can't move the page. */
  onMove?: () => void;
  /** What shows instead of the page's text: a database's table (M3 PR 3). */
  body?: ReactNode;
  /** What shows above the page's text: a row's database and properties. */
  above?: ReactNode;
  /** The thread or block to open at, from a notification (M5 PR 2). */
  target?: Target | null;
  /** The page's comments, beside its text (M5 PR 1); absent where the page has no text to comment on. */
  comments?: PageComments;
  /** The page's old versions (M5 PR 4); absent where this person can't edit the page or there's no server to ask. */
  history?: HistoryApi;
  /** The reader's star on this page (M1b PR 1); absent where the server doesn't take one. */
  favorite?: { on: boolean; set: (on: boolean) => void };
  /**
   * Reads link cards' titles (M1b PR 3). Given for every page, so a change of access never remounts the editor: only an
   * editable page asks (the editor checks), and the server answers only someone who can edit it.
   */
  linkTitle?: (pageId: string, url: string) => Promise<string | null>;
  onRename: (title: string) => void;
  onTrash: () => void;
  /** A dialog is over the page on a phone: the page is out of reach behind it. */
  covered?: boolean;
  /** Told whether the page's comments or history are over the screen on a phone. */
  onSheet?: (shown: boolean) => void;
  /** Inline assist (M6 PR 1); absent where the page's text isn't shown here. */
  ai?: PageAi;
};
/** What inline assist needs: what the server says about AI, given only to someone who can edit the page. */
type PageAi = {
  status: AiStatus | null;
  ask: (request: InlineRequest, signal: AbortSignal, onLine: (line: InlineLine) => void) => Promise<void>;
  allowPrivate: () => Promise<void>;
  /** Asks the server about AI again. */
  stale: () => void;
};
/** What a page's comments need: the device's rows, who reads, and what they may do. */
type PageComments = { rows: ThreadSource & ShareSource & { commentWrites: CommentWrites }; workspaceId: string; me: string; mayComment: boolean; /** Whether this device has everything once: until then no threads may only mean not yet. */ synced: boolean; moderator: boolean; nameOf: (userId: string) => string | undefined; people: readonly Person[]; members: readonly MemberRow[]; guest: boolean; onError: (message: string) => void };

function PageView({ page, connect, refs, writer, arriving, made, earlyTexts, private: mine, section, steps, openPage, onNoAccess, local, onShare, onMove, onRename, onTrash, body, above, comments, history, favorite, linkTitle, target = null, covered = false, onSheet, ai }: PageViewProps) {
  // The history panel, and the version shown in the page's place.
  const [inHistory, setInHistory] = useState(false);
  const [version, setVersion] = useState<VersionBody | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const show = (next: VersionBody | null) => {
    setRefusal(null);
    setVersion(next);
  };
  const [restored, setRestored] = useState(0);
  const browsing = inHistory && history !== undefined && comments !== undefined;
  // On a phone the comments and the history are a full-height sheet over the page (M1b plan, "Phones"). The comments
  // stay mounted when it's closed: they draw their threads in the page.
  const narrow = useNarrow();
  const [commentsOpen, setCommentsOpen] = useState(false);
  const threads = useThreads(comments?.rows ?? null, page.id);
  const openThreads = threads?.filter((t) => t.resolvedAt === null).length ?? 0;
  // Beside the text on a computer (decision 0131), apart from the phone's sheet, or a window made narrow would put that
  // over the page. Null until it's known whether the page opens with it.
  const [column, setColumn] = useState<boolean | null>(null);
  // Presses of the selection toolbar's Comment, each starting a thread (M6 PR 1).
  const [commentAsked, setCommentAsked] = useState(0);
  const commentsButton = useRef<HTMLButtonElement>(null);
  const actionsButton = useRef<HTMLButtonElement>(null);
  // How the page's text is saved, as the editor tells. One live region says it, here in the header.
  const [saveState, setSaveState] = useState<EditorState>("connecting");
  const versionsBack = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  // Where the keyboard goes once the sheet closes: the button that opened it.
  const returnTo = useRef<HTMLElement | null>(null);
  const sheetShown = narrow && (browsing ? version === null : commentsOpen);
  const closeSheet = () => {
    if (browsing) {
      // Beside the page nothing is in the way of the button; under a phone's sheet it's inert until that has gone.
      if (narrow) returnTo.current = actionsButton.current;
      else actionsButton.current?.focus();
      setInHistory(false);
      show(null);
      return;
    }
    returnTo.current = commentsButton.current;
    setCommentsOpen(false);
  };
  // What's behind the sheet, or behind a dialog over the page, is out of reach while it's up.
  const behind = covered || sheetShown;
  const restore = async () => {
    if (history === undefined || version === null) return;
    setRestoring(true);
    setRefusal(null);
    try {
      await history.restoreVersion(page.id, version.id);
      show(null);
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : String(error));
    }
    // After a failure too: the page as it was may have been kept.
    setRestored((n) => n + 1);
    setRestoring(false);
  };
  const attachments = useMemo(() => memberAttachments(page.id), [page.id]);
  const versionId = version?.id ?? null;
  const versionFiles = useMemo(() => (versionId === null ? attachments : versionAttachments(versionId)), [versionId, attachments]);
  const [editor, setEditor] = useState<CommentsPanelProps["editor"]>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // A notification's thread opens the phone's sheet to show it, when it arrives (not again on closing the sheet). A
  // thread tapped in the page doesn't: that tap is as often to edit its words, and the sheet would cover them. The
  // Comments button then opens at that thread.
  const threadTarget = target?.kind === "thread" ? target.id : null;
  useEffect(() => {
    if (threadTarget === null) return;
    if (narrow) setCommentsOpen(true);
    else setColumn(true);
    // Not again as the window changes width: the address keeps the thread, and the reader may have closed it.
  }, [threadTarget]);
  // Decided once, as the page opens: a thread that arrives later mustn't move the text under someone reading or writing.
  const known = threads !== null && (threads.length > 0 || comments?.synced === true);
  useEffect(() => {
    if (!narrow && known) setColumn((now) => now ?? (openThreads > 0 && editor?.isFocused !== true));
  }, [narrow, known]);
  // The sheet a phone had open is the column once it's turned: what is being written there stays in sight. A layout
  // effect, so the keyboard doesn't leave it for one frame.
  useLayoutEffect(() => {
    if (!narrow && commentsOpen) setColumn(true);
  }, [narrow]);
  const beside = !narrow && (browsing || column === true);
  // Opened, it shows the chosen thread; and under the text, where a smaller window has it, it comes into view if it was
  // asked for.
  const columnAsked = useRef(false);
  useEffect(() => {
    if (narrow || column !== true) return;
    const panel = sheet.current?.querySelector(".comments");
    const chosen = selected === null ? null : (panel?.querySelector(`[data-thread="${CSS.escape(selected)}"]`) ?? null);
    if (chosen !== null) intoView(chosen);
    else if (columnAsked.current) intoView(panel ?? null);
    columnAsked.current = false;
  }, [narrow, column]);
  // Shown, the sheet takes the keyboard and shows the chosen thread; hidden, it gives the keyboard back. A layout effect:
  // the keyboard moves in the same commit as what is drawn, never a frame after it.
  useLayoutEffect(() => {
    onSheet?.(sheetShown);
    if (sheetShown) {
      sheet.current?.focus();
      if (selected !== null) sheet.current?.querySelector(`[data-thread="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (browsing && version !== null) versionsBack.current?.focus();
    else returnTo.current?.focus();
    returnTo.current = null;
  }, [sheetShown]);
  useEffect(() => () => onSheet?.(false), []);
  // The people mentioned here since the page opened, for saying which of them aren't told.
  const [mentioned, setMentioned] = useState<readonly Mentioned[]>([]);
  const mention = (userIds: string[], inComment: boolean) =>
    setMentioned((list) => [...list, ...userIds.filter((id) => !list.some((m) => m.userId === id && m.inComment === inComment)).map((userId) => ({ userId, inComment }))]);
  const shares = useShares(comments === undefined || comments.guest || mentioned.length === 0 ? null : comments.rows, page.id);
  useBlockTarget(editor, target?.kind === "block" ? target.id : null);
  const [title, setTitle] = useState(page.title);
  // A rename from elsewhere arrives through PowerSync; show it unless this field holds an edit of its own.
  const shown = useRef(page.title);
  useEffect(() => {
    // Read now: React may run the function below only once the ref has moved on.
    const before = shown.current;
    setTitle((t) => (t === before ? page.title : t));
    shown.current = page.title;
  }, [page.title]);
  const commit = () => {
    if (writer && title !== page.title) onRename(title);
  };
  const titleField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (made.current !== page.id) return;
    made.current = null;
    // Unless something being typed in took the keyboard meanwhile, such as search.
    if (document.activeElement?.matches("input, textarea, [contenteditable='true']") !== true) titleField.current?.focus();
  }, []);
  // Enter in the title goes on to the page's text. Until that has opened, `EarlyText` takes what is typed.
  const [early, setEarly] = useState<"none" | "kept" | "typing">(earlyTexts.has(page.id) ? "kept" : "none");
  const startText = (at: NonNullable<typeof editor>) => {
    at.commands.focus("start", { scrollIntoView: false });
    // The command waits for the next frame, and a letter typed before it would go in the title.
    at.view.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    // The Enter that picks a word being composed (Japanese, Chinese, Korean) isn't the title's.
    // Safari says so only by the key's code.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      // Or the text, which has the keyboard by then, would take the Enter too.
      e.preventDefault();
      (e.target as HTMLInputElement).blur();
      if (writer && body === undefined && !browsing) {
        if (editor !== null) startText(editor);
        // Offline a new page may not open for hours, and nothing typed here is kept once the app closes.
        else if (onlineNow()) setEarly("typing");
      }
    }
    if (e.key === "Escape") setTitle(page.title);
  };
  const actions: MenuItem[] = [
    ...(history === undefined || comments === undefined || arriving !== null
      ? []
      : [
          {
            label: browsing ? "Close history" : "History",
            icon: "clock",
            onSelect: () => {
              if (browsing) return closeSheet();
              setInHistory(true);
              show(null);
            },
          } satisfies MenuItem,
        ]),
    ...(onMove === undefined ? [] : [{ label: "Move", icon: "move", onSelect: onMove } satisfies MenuItem]),
    ...(writer ? [{ label: "Move to trash", icon: "trash", risky: true, apart: true, onSelect: onTrash } satisfies MenuItem] : []),
  ];
  return (
    <article className="page-view">
      <header inert={behind}>
        <PagePath section={section} steps={steps} hrefOf={pagePath} onOpen={openPage} />
        {body !== undefined || arriving !== null ? null : (
          // Nothing while an old version is shown: it would seem to be about that.
          <p className={`${stateClass(saveState)}${SHORT_STATES.has(saveState) ? "" : " long"}`} role="status" aria-live="polite" data-state={saveState}>
            {browsing && version !== null ? "" : STATE_LABEL[saveState]}
          </p>
        )}
        <div className="actions">
        {favorite === undefined ? null : (
          <button type="button" className="link star" aria-pressed={favorite.on} aria-label="Favorite" title={favorite.on ? "Remove from Favorites" : "Add to Favorites"} onClick={() => favorite.set(!favorite.on)}>
            <Icon name="star" filled={favorite.on} />
          </button>
        )}
        {comments === undefined || body !== undefined || arriving !== null ? null : (
          // Pressing it mustn't take the selection from the page before the panel's Comment reads it.
          <button
            ref={commentsButton}
            type="button"
            className="link more comments-button"
            title="Comments"
            aria-expanded={!browsing && (narrow ? commentsOpen : column === true)}
            aria-controls="page-sheet"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (browsing) {
                setInHistory(false);
                show(null);
              }
              if (narrow) return setCommentsOpen(true);
              columnAsked.current = true;
              // Closed here, it isn't waiting as a sheet when the window is narrow again.
              setCommentsOpen(false);
              setColumn(browsing || column !== true);
            }}
            aria-label={openThreads === 0 ? "Comments" : `Comments, ${openThreads} open`}
          >
            <Icon name="chat" />
            {openThreads === 0 ? null : <span className="count">{openThreads > 99 ? "99+" : openThreads}</span>}
          </button>
        )}
        {onShare === undefined ? null : (
          <button type="button" className="secondary" onClick={onShare}>
            Share
          </button>
        )}
        {actions.length === 0 ? null : (
          <Menu className="link more" label="Page actions" align="end" items={actions} buttonRef={actionsButton}>
            <Icon name="more" />
          </Menu>
        )}
        </div>
        <input ref={titleField} className="title" aria-label="Page title" placeholder="Untitled" value={title} maxLength={2000} readOnly={!writer} onChange={(e) => setTitle(e.target.value)} onBlur={commit} onKeyDown={onKey} />
      </header>
      {mine ? (
        <p className="private-note" role="note">
          Private: only you can see this {page.kind === "database" ? "database" : "page"}.
        </p>
      ) : null}
      {above === undefined ? null : (
        <div className="page-above" inert={behind}>
          {above}
        </div>
      )}
      {comments === undefined || mentioned.length === 0 || sheetShown ? null : (
        <div className="page-above" inert={behind}>
          <CantSee
            mentioned={mentioned}
            audience={{ me: comments.me, members: comments.members, private: mine, row: page.kind === "row", shares } satisfies Audience}
            nameOf={comments.nameOf}
            onDismiss={() => setMentioned([])}
            {...(onShare === undefined ? {} : { onShare })}
          />
        </div>
      )}
      {early === "none" || body !== undefined || browsing ? null : (
        <div className="page-above" inert={behind}>
          <EarlyText
            editor={editor}
            start={earlyTexts.get(page.id) ?? ""}
            focus={early === "typing"}
            onKeep={(text) => void (text === "" ? earlyTexts.delete(page.id) : earlyTexts.set(page.id, text))}
            onDone={(keyboard) => {
              setEarly("none");
              if (keyboard) editor?.view.focus();
            }}
          />
        </div>
      )}
      {body !== undefined ? (
        <div className="page-above" inert={behind}>
          {body}
        </div>
      ) : arriving !== null ? (
        <p className="empty" role="status">
          {arriving === "new" ? "Saving the new page." : "Bringing the page back."} Its text opens once the server has it, which needs a connection.
        </p>
      ) : (
        <div className={beside ? "page-body with-comments" : "page-body"}>
          <div className="page-text" inert={behind}>
            {/* Kept open under a version, so it goes on receiving what others write. */}
            <div hidden={browsing && version !== null}>
              <PageEditor
                pageId={page.id}
                connect={connect}
                refs={refs}
                openPage={openPage}
                onNoAccess={onNoAccess}
                attachments={attachments}
                onState={setSaveState}
                {...(local === undefined ? {} : { local })}
                {...(linkTitle === undefined ? {} : { linkTitle: (url: string) => linkTitle(page.id, url) })}
                // Told of the editor even without comments (rows not open yet), since inline assist needs it too.
                comments={{ onEditor: setEditor, onSelect: setSelected }}
                {...(comments === undefined ? {} : { onMention: (id: string) => mention([id], false) })}
                {...(ai === undefined ? {} : { aiSlash: () => ai.status?.available === true && onlineNow() })}
              />
            </div>
            {editor === null || browsing || ai === undefined ? null : (
              <InlineAssist
                editor={editor}
                pageId={page.id}
                title={page.title}
                status={ai.status}
                privatePage={mine}
                ask={ai.ask}
                allowPrivate={ai.allowPrivate}
                onStale={ai.stale}
                {...(comments?.mayComment === true
                  ? {
                      onComment: () => {
                        if (narrow) setCommentsOpen(true);
                        else setColumn(true);
                        setCommentAsked((n) => n + 1);
                      },
                    }
                  : {})}
              />
            )}
            {browsing && version !== null && narrow ? (
              <button ref={versionsBack} type="button" className="link versions-back" onClick={() => show(null)}>
                <Icon name="back" /> All versions
              </button>
            ) : null}
            {browsing && version !== null ? (
              <VersionView version={version} title={page.title} editor={editor} refs={refs} openPage={openPage} attachments={versionFiles} restoring={restoring} problem={refusal} onRestore={() => void restore()} />
            ) : null}
          </div>
          {comments === undefined ? null : (
            <div
              id="page-sheet"
              ref={sheet}
              className={narrow ? "sheet" : "beside"}
              hidden={narrow ? !sheetShown : !beside}
              tabIndex={narrow ? -1 : undefined}
              {...(narrow ? { role: "dialog", "aria-modal": true, "aria-label": browsing ? "History" : "Comments" } : {})}
              onKeyDown={(e) => {
                if (narrow && e.key === "Escape" && !e.defaultPrevented) closeSheet();
              }}
            >
              {narrow && !browsing ? (
                <button type="button" className="link sheet-close" onClick={closeSheet}>
                  Close
                </button>
              ) : null}
              {/* On a phone with the comments up, where a comment that mentioned them was written: in the sheet, not under it. */}
              {sheetShown && !browsing && mentioned.length > 0 ? (
                <CantSee
                  mentioned={mentioned}
                  audience={{ me: comments.me, members: comments.members, private: mine, row: page.kind === "row", shares } satisfies Audience}
                  nameOf={comments.nameOf}
                  onDismiss={() => setMentioned([])}
                  {...(onShare === undefined ? {} : { onShare })}
                />
              ) : null}
              {browsing ? (
            <HistoryPanel
              pageId={page.id}
              me={comments.me}
              api={history}
              shown={version}
              onShow={show}
              restored={restored}
              onClose={closeSheet}
            />
          ) : (
            <PageCommentsPanel pageId={page.id} comments={comments} threads={threads ?? []} editor={editor} selected={selected} onSelected={setSelected} focus={threadTarget} onMentioned={(ids) => mention(ids, true)} startAsked={commentAsked} />
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/** How long to wait for a notification's block to arrive with the page's text before leaving the reader where they are. */
const TARGET_WAIT_MS = 10_000;

/** Scrolls to a block once, as soon as the page has it, and flashes it. */
function useBlockTarget(editor: CommentsPanelProps["editor"], blockId: string | null) {
  useEffect(() => {
    if (editor === null || blockId === null) return;
    const until = Date.now() + TARGET_WAIT_MS;
    const stop = () => void editor.off("update", look);
    const look = () => {
      const found = editor.isDestroyed ? null : findBlock(editor.state.doc, blockId);
      if (found !== null) {
        const dom = editor.view.nodeDOM(found.pos);
        if (dom instanceof HTMLElement) {
          dom.scrollIntoView({ block: "center" });
          // Not a class: the editor would take a change to its own elements for an edit.
          dom.animate?.([{ backgroundColor: "rgb(232 185 49 / 45%)" }, { backgroundColor: "transparent" }], { duration: 2_000 });
        }
      }
      if (found !== null || Date.now() > until) stop();
    };
    editor.on("update", look);
    look();
    return stop;
  }, [editor, blockId]);
}

type PageCommentsPanelProps = {
  pageId: string;
  comments: PageComments;
  threads: readonly Thread[];
  editor: CommentsPanelProps["editor"];
  selected: string | null;
  onSelected: (id: string | null) => void;
  focus: string | null;
  onMentioned: (userIds: string[]) => void;
  startAsked: number;
};
function PageCommentsPanel({ pageId, comments, threads, editor, selected, onSelected, focus, onMentioned, startAsked }: PageCommentsPanelProps) {
  return (
    <CommentsPanel
      pageId={pageId}
      workspaceId={comments.workspaceId}
      me={comments.me}
      threads={threads}
      writes={comments.rows.commentWrites}
      editor={editor}
      mayComment={comments.mayComment}
      moderator={comments.moderator}
      nameOf={comments.nameOf}
      selected={selected}
      onSelected={onSelected}
      people={comments.people}
      focus={focus}
      onMentioned={onMentioned}
      onError={comments.onError}
      startAsked={startAsked}
    />
  );
}

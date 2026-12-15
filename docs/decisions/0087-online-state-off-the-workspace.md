# 0087: The workspace doesn't follow the connection

- Status: accepted
- Date: 2026-12-15
- Evidence: `apps/web/src/workspace/online.ts` and its test; `apps/web/src/workspace/Workspace.tsx` (the AI status, the slash menu's Ask AI); `apps/web/src/ai/InlineAssist.tsx`, `apps/web/src/ai/ChatPanel.tsx` and their tests; `apps/web/src/workspace/Workspace.ai.test.tsx`; `apps/web/bench/rows.bench.ts`
- Plan: [M6 acceptance](../design/m6-acceptance.md#speed), "Speed"

## Context

M6's acceptance timings found reopening the app offline with 10,000 pages about 60 ms slower at 4× slowed CPU since M6 PR 1 (#99): 396 ms against 333 before M6. The spike set 350 ms. Profiles of the tab being opened showed the same main-thread work, only more waiting.

PR 1 kept whether the browser was online in the workspace (`useOnline`), so that Ask AI, chat and the AI status could follow it. The bench, like a person, still has the app open in another tab when the connection goes. That tab got the `offline` event and drew its whole workspace again, the page list's 10,000 pages too, while the new tab opened. The two tabs share the local database's worker, which traces showed busy about 180 ms longer. The tab being opened starts offline and gets no event. With the listener gone, and nothing else changed, the time went back to 332–340 ms. Keeping the value with `useState` and a listener instead of `useSyncExternalStore` made no difference: any change in the workspace draws it all again.

## Decision

- **The workspace keeps no online state.** The parts that show it follow it themselves, through `useOnline` in `workspace/online.ts`, the hook the template picker already used, moved out of `TemplatePicker.tsx`:
  - Ask AI's toolbar (`InlineAssist`) and chat (`ChatPanel`) take `online` only to be told in tests; otherwise they follow the browser. Going offline draws them again, not the page list.
  - The slash menu asks `navigator.onLine` as it opens, as it already asked whether AI is available.
- **The AI status is asked for again on the window's `online` event**, whether or not the window is in front, as it was when `online` was one of the status effect's inputs. Going offline doesn't ask: the request would fail, and a failure without an answer leaves what was known.
- **An answer the same as the one known is not stored** (`sameStatus`, field by field): each answer is a new object, and storing it would draw the whole workspace again once the answer came, on coming back online and on every focus of the window.
- A workspace test, with no page open and chat closed, fires `offline` and `online` with a React `Profiler` around the workspace and expects no commit, before the answer comes or after it, when it's unchanged. If the workspace itself follows the connection again, or stores an unchanged answer, the test fails. Parts shown only with a page open or chat open, Ask AI and chat themselves, do draw again on the event, as they should; the test doesn't cover anything else added there.

## Consequences

- Offline reopen at 4× is back to 331–335 ms against main's 393–440, alternating on one machine; online reopen and the other measures are unchanged.
- Each open tab now draws only Ask AI and chat again when the connection changes, and the workspace once more only if the answer about AI changed. A later feature that wants to show the connection should use `useOnline` in its own component, not in the workspace. The hook's comment says so.
- Nothing is stored, and no migration or dependency is added.

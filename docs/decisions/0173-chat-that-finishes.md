# 0173: Chat finishes what it's asked, and doesn't offer what it can't do

- Status: accepted
- Date: 2026-12-27
- Evidence: `apps/server/src/ai/chat-databases.test.ts`, `apps/server/src/ai/settings.test.ts`, `packages/ai/src/claims.test.ts`, `packages/ai/src/prompts.test.ts`, `packages/ai/src/earlier.test.ts`, `apps/web/src/ai/ChatPanel.test.tsx`, `apps/web/src/database/totals.test.ts`, `apps/web/src/database/columnTotals.test.tsx`, `apps/web/e2e/chat.spec.ts`, `apps/web/e2e/column-totals.spec.ts`

## Context

Asked for a page with three pages inside it, chat on a team's own model proposed the first page and then ran out of its three minutes. Even with more time it couldn't have gone on: a page could go only under one that existed, so the person had to apply the first and ask again. Asked to line up a column of numbers on the right, chat offered to, and had no way to.

## Decision

**An answer has ten minutes on a service of the workspace's own, and three on a paid one.** A model on one computer may need minutes for one page. The other limits stay: 20 tool calls, the answer's spending limit, and Stop. The connection and the provider have the same clock as the answer, or the shortest would still end it. Inline assist keeps three. A request counts as abandoned, and is charged what it reserved, after fifteen minutes instead of ten, so none is while its answer may still come.

**A blank line goes to the tab every 20 seconds while an answer is written,** so nothing between the two takes a silent connection for a dead one. A tab has always skipped blank lines.

**A new page can go inside one proposed in the same answer.** The model names the other's card, by the id its call came back with, or by its title when it makes the calls together and only one page of the answer has that title. The proposal holds that id as `under`, which the server never applies: once the page above is made, the tab sends the new page's id as the parent. The server checks that parent as it checks any other.

- **Apply all** on the outer page's card makes it and everything inside it, in order. If one can't be made, those inside it wait, and the others go on. Each card keeps its own key, so trying again makes nothing twice.
- A card inside can't be applied before the one above it. If that one is discarded, the card says so and offers the top of the workspace, or of Private.
- **Private holds all the way down.** A page inside a Private one is Private, whatever the model says, and whatever order the calls come in: one that couldn't be put there isn't offered to others when it comes back. A Private page can't be put inside one others will see.
- A tab opened before this release says so by what it can show (`x-chat-shows`). Its model isn't told of any of this.
- In later questions the model is told that such a page was to go inside another, without the card's id, which means nothing by then.

**Chat is told what it has no tool for:** a database's columns, formulas, views, filters and sorts, and how anything looks. When such a thing was asked for and nothing was proposed, the note under the answer says what chat can change. The button that asks for it as a change is left out, since it would come to the same.

**Numbers line up on the right in every table,** with their heading and total, and with digits of equal width. There is no setting. A formula or rollup column does so when the first of its shown rows with a result gives a number. A number too long for its column keeps its first digits and is cut at the end.

## Consequences

- One slow answer can hold a connection for ten minutes. New requests are limited to 30 a minute for each person; how many are open at once isn't limited, as before.
- What was asked for is judged by its words, in English. When unsure, the note and its button stay as they were.
- A formula column with no results yet, or with only errors, is drawn on the left until one arrives.
- Not included: databases proposed inside a proposed page, and changing columns or views from chat.

# Architecture

How Decklepad's parts fit together, at a glance. The reasons are in the [decision records](decisions); what protects what is on the [security page](security.md).

```mermaid
flowchart TB
  app["<b>Web app</b><br/>works offline, keeps<br/>a copy on the device"]
  tools["<b>Your own AI tools</b><br/>connected over MCP"]
  visitor["<b>Public link visitors</b><br/>read only, no account"]

  subgraph host["Decklepad's server"]
    rows["<b>PowerSync</b><br/>sends each person<br/>the rows they may see"]
    pages["<b>Page service</b><br/>live editing<br/>of page text"]
    api["<b>API</b><br/>sign-in, permissions,<br/>row changes, files, search,<br/>import, export, AI"]
    db[("<b>Postgres</b><br/>rows, page text,<br/>accounts")]
    files[("<b>Files</b><br/>images and<br/>attachments")]
  end

  outside["<b>Outside services</b><br/>AI models, email, Google,<br/>Slack, Stripe, websites"]
  bucket[("<b>Encrypted backups</b><br/>kept off the server")]

  %% The first line draws nothing: it keeps PowerSync between the app and Postgres.
  app ~~~ rows ~~~ db
  rows -->|"rows"| app
  pages <-->|"page text"| app
  app <-->|"changes, files,<br/>search, Chat"| api
  tools <-->|"reads<br/>and edits"| api
  visitor <-->|"page text"| pages
  visitor <-->|"files"| api
  api <-->|"page text for<br/>AI and imports"| pages
  db -->|"changed rows"| rows
  pages <--> db
  api <--> db
  api <--> files
  api <--> outside
  db --> bucket
  files --> bucket
```

## How to read it

- **There are two kinds of data.** A page's text is a shared document that several people can type in at once, looked after by the page service. Everything else is rows: the page list, databases, comments. Both are stored in Postgres.
- **Rows go round in a circle.** The app sends a change to the API, which checks it and writes it to Postgres. PowerSync then sends it to everyone who may see it, and to nobody else.
- **Images and attachments go through the API.** It checks who is asking every time.
- **Only the server decides who may see or change what.** The app never does. When someone loses access, the page service is told at once and closes the pages they have open. Their device's copy is removed the next time it connects.
- **The app works offline.** It keeps pages and rows on the device, and sends what changed once it's back.
- **AI and imports follow the same rules as people.** They can reach only what the person who asked can. Chat changes nothing until that person clicks Apply. Changes to a page's existing text go through the page service, so anyone with the page open sees them right away.
- **A public link shows a page without an account.** The API checks the link and sends the page's files; the page service sends its text, read only.
- **Outside services are mostly optional.** Without one, only its feature is off. Signing in needs at least one of two: Postmark, which emails the codes, or Google. "Websites" are the pages people link to, whose titles the API looks up.
- **Backups are encrypted before they leave the server,** once they are set up: the database continuously, the files every 15 minutes.
- **Not drawn:** Caddy, which gives all of it one address; ClamAV, which checks uploaded and imported files for viruses; and the public site with its import check, which are static pages on their own.

## Where the code is

| Part | Code |
| --- | --- |
| Web app | `apps/web` |
| Public site and import check | `apps/web/site`, `apps/web/check`, `deploy/site` |
| API | `apps/server` |
| Page service | `apps/sync` |
| Who may see and change what | `packages/access` |
| Which rows PowerSync sends to whom | `powersync` |
| Page format and editor | `packages/editor` |
| Import, export, formulas, search, notifications, AI, templates | `packages/import`, `export`, `formula`, `search`, `notify`, `ai`, `templates` |
| Shared data types, and the short-lived passes between services | `packages/schema`, `packages/tokens` |
| Database changes | `packages/db` |
| Running it | `deploy/coolify`, `deploy/staging`, `deploy/backup` |

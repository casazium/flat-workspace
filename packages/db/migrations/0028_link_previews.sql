-- Link previews (M1b PR 3; docs/design/m1b-workspace.md, "Link previews"; decision 0074).

-- Each title a person asked the server to read, kept an hour, so the limit of 30 an hour holds across servers. Asked,
-- not read: a failed fetch counts too, so the limit also bounds how many addresses someone can try. Rows older than an
-- hour are deleted whenever anyone asks.
CREATE TABLE app.link_preview_request (
  user_id text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX link_preview_request_user ON app.link_preview_request (user_id);
CREATE INDEX link_preview_request_at ON app.link_preview_request (at);

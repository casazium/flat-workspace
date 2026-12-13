-- Templates (M1b PR 4; docs/design/m1b-workspace.md, "Templates"; decision 0075).

-- Each copy of a template a person asked for, by the id their device made for the request, written in the same
-- transaction as the copy. Asking again with that id (a retry after a lost answer, a second tap) answers with the same
-- page instead of making another; the same id for another template or place is refused. Kept per person, and kept
-- when the copy is deleted, so an old retry never makes a new copy. No reference to the page or its parent for that
-- reason; the person's and the workspace's go with them.
CREATE TABLE app.template_request (
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  request_id   text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  template     text NOT NULL CHECK (length(template) BETWEEN 1 AND 64),
  destination  text NOT NULL CHECK (destination IN ('top', 'private', 'page')),
  parent_id    text CHECK ((destination = 'page') = (parent_id IS NOT NULL)),
  page_id      text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_id)
);
CREATE INDEX template_request_workspace ON app.template_request (workspace_id);

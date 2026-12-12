import { MAX_SLACK_ITEMS, slackMessage } from "@workspace/notify";
import { DeliveryError, type Channel } from "../notification-delivery.ts";
import { SlackError } from "./api.ts";
import { openToken, type InstallDeps } from "./install.ts";

/**
 * Direct messages in Slack about what went unread (docs/design/m5-comments.md, "Slack"; M5 PR 5; decision 0069), as a
 * delivery channel beside email. A person is found by the address they sign in with each time, so nothing of their Slack
 * account is kept here, and one who changes address or leaves Slack is never sent to by an old record.
 */

/** The token is no use any more: the app was removed from Slack, or must be let in again. */
const DEAD = new Set(["token_revoked", "account_inactive", "invalid_auth", "not_authed", "token_expired", "missing_scope", "team_access_not_granted"]);
/** This person can't be sent to; the next may. */
const UNREACHABLE = new Set(["channel_not_found", "user_not_found", "user_disabled", "user_not_visible", "cannot_dm_bot"]);

export function slackChannel({ pool, api, key }: InstallDeps): Channel {
  const install = "SELECT 1 FROM app.slack_install i WHERE i.workspace_id = n.workspace_id AND i.broken_at IS NULL";
  /** Only the token that failed: someone may have connected again meanwhile. */
  const broke = (workspaceId: string, token: Buffer) => pool.query("UPDATE app.slack_install SET broken_at = now() WHERE workspace_id = $1 AND token = $2", [workspaceId, token]);
  return {
    name: "Slack message",
    table: "notification_slack",
    setting: "slack",
    limit: MAX_SLACK_ITEMS,
    // Not what was told before Slack was connected.
    covers: `EXISTS (${install} AND n.told_at > i.connected_at)`,
    open: `EXISTS (${install} AND (i.hold_until IS NULL OR i.hold_until <= now()))`,
    send: async ({ workspaceId, email, ...due }) => {
      const { rows } = await pool.query<{ token: Buffer }>("SELECT token FROM app.slack_install WHERE workspace_id = $1 AND broken_at IS NULL", [workspaceId]);
      const [stored] = rows;
      // Disconnected since they were claimed.
      if (stored === undefined) return false;
      const token = openToken(key, workspaceId, stored.token);
      if (token === null) {
        await broke(workspaceId, stored.token);
        throw new DeliveryError(`the token for ${workspaceId} doesn't open with SLACK_TOKEN_KEY; its owner must connect Slack again`, { drop: true });
      }
      try {
        const user = await api.findUser(token, email);
        if (user === null) return false;
        await api.send(token, user, slackMessage(due));
        return true;
      } catch (error) {
        if (!(error instanceof SlackError)) throw error;
        if (error.waitS !== null) {
          // The limit is the Slack team's, so everyone in the workspace waits, and other workspaces don't.
          await pool.query("UPDATE app.slack_install SET hold_until = now() + make_interval(secs => $2) WHERE workspace_id = $1", [workspaceId, error.waitS]);
          throw new DeliveryError(error.message, { waitS: error.waitS });
        }
        if (DEAD.has(error.code)) {
          await broke(workspaceId, stored.token);
          throw new DeliveryError(`${error.message}; ${workspaceId} must connect Slack again`, { drop: true });
        }
        throw new DeliveryError(error.message, { drop: UNREACHABLE.has(error.code) });
      }
    },
  };
}

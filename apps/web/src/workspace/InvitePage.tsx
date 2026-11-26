import { useState, type FormEvent } from "react";
import { ApiError, type Api } from "./api.ts";

/**
 * Accepting an invite link: /invite#<secret>. The secret stays in the fragment, which browsers never send to a server
 * or put in a Referer, and is only posted once, with the name the person wants others to see.
 */
export function InvitePage({ api, secret, onSignedIn }: { api: Pick<Api, "acceptInvite">; secret: string; onSignedIn: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (secret === "") {
    return (
      <main className="page narrow">
        <h1>Invite link incomplete</h1>
        <p>This link is missing its code. Open the full link from your invitation.</p>
      </main>
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim() === "") {
      setError("Enter the name others will see.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.acceptInvite(secret, name.trim());
      onSignedIn();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 403 ? "This invite link has expired or was already used. Ask for a new one." : (e as Error).message);
      setBusy(false);
    }
  }

  return (
    <main className="page narrow">
      <h1>Join the workspace</h1>
      <form onSubmit={submit}>
        <label>
          Your name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus autoComplete="name" />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "Joining…" : "Join"}
        </button>
        {error === null ? null : (
          <p className="problem" role="alert">
            {error}
          </p>
        )}
      </form>
    </main>
  );
}

import { Connection, MessageType } from "@hocuspocus/server";

/**
 * Presence is kept from connections without a user (docs/design/m2-sync.md, "Read-only links"; M2 PR 6b). A read-only
 * link's viewer (PR 12) must not see members' names and cursors, and Hocuspocus has no per-connection filter on
 * outgoing presence. Every message it sends to a connection goes through `Connection.send`, the first presence snapshot
 * a connection gets as it opens included, so the filter sits there. Hocuspocus is pinned to an exact version, and the
 * tests fail if an upgrade sends presence another way.
 */

/** A Hocuspocus message's type: after the document name (a length-prefixed string), a variable-length integer. */
export function messageType(message: Uint8Array): number | null {
  let at = 0;
  const readVarUint = (): number | null => {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      if (at >= message.length) return null;
      const byte = message[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    return null;
  };
  const nameLength = readVarUint();
  if (nameLength === null || at + nameLength > message.length) return null;
  at += nameLength;
  return readVarUint();
}

export const isPresenceMessage = (message: Uint8Array): boolean => messageType(message) === MessageType.Awareness;

/** A connection gets presence only if it belongs to a user. */
export const receivesPresence = (context: unknown): boolean => typeof (context as { userId?: unknown } | null | undefined)?.userId === "string";

let installed = false;

/** Installs the filter on Hocuspocus's Connection, once per process. */
export function keepPresenceFromUserless(): void {
  if (installed) return;
  installed = true;
  const send = Connection.prototype.send;
  Connection.prototype.send = function (this: Connection, message: Uint8Array) {
    if (!receivesPresence(this.context) && isPresenceMessage(message)) return;
    send.call(this, message);
  };
}

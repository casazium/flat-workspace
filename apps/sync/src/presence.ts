import { Connection, MessageType } from "@hocuspocus/server";

/**
 * Presence is filtered per connection as it goes out (docs/design/m2-sync.md, "Read-only links"; M2 PR 6b and 14d):
 *
 * - a connection without a user, a read-only link's viewer (PR 12), gets nobody's presence;
 * - a guest gets no other guest's presence, as the rows show a guest no other guest (decision 7). Owners, admins and
 *   members see everyone, guests included, and guests see them.
 *
 * Hocuspocus has no per-connection filter on outgoing presence, and sends one message to every connection on a page.
 * Every message it sends to a connection goes through `Connection.send`, the first presence snapshot a connection gets
 * as it opens included (from its constructor, before any hook), so the filter sits there, and works only from what the
 * connection's context held when it authenticated and from which Yjs clients on the page are guests'. Hocuspocus is
 * pinned to an exact version, and the tests fail if an upgrade sends presence another way.
 */

/** A Hocuspocus message's type: after the document name (a length-prefixed string), a variable-length integer. */
export function messageType(message: Uint8Array): number | null {
  const name = varUint(message, 0);
  if (name === null || name.next + name.value > message.length) return null;
  return varUint(message, name.next + name.value)?.value ?? null;
}

export const isPresenceMessage = (message: Uint8Array): boolean => messageType(message) === MessageType.Awareness;

/** Reads a variable-length unsigned integer at `at`: its value and where the next field starts, or null if cut short. */
function varUint(bytes: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    if (at >= bytes.length) return null;
    const byte = bytes[at++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return { value, next: at };
  }
  return null;
}
function writeVarUint(out: number[], value: number): void {
  while (value > 0x7f) {
    out.push((value % 0x80) | 0x80);
    value = Math.floor(value / 0x80);
  }
  out.push(value);
}

/**
 * A presence message without the states of the clients `hide` picks, byte for byte otherwise: Hocuspocus writes the
 * page's address, the message type, then y-protocols' awareness update as a length-prefixed array, which holds a count
 * and, per client, its id, its clock and its state as length-prefixed JSON. Answers the message itself when nothing is
 * hidden, and null when nothing is left or the message can't be read, so a message the filter can't read is never sent.
 */
export function withoutClients(message: Uint8Array, hide: (clientId: number) => boolean): Uint8Array | null {
  const name = varUint(message, 0);
  if (name === null || name.next + name.value > message.length) return null;
  const type = varUint(message, name.next + name.value);
  const length = type === null ? null : varUint(message, type.next);
  if (type === null || length === null || length.next + length.value !== message.length) return null;
  const count = varUint(message, length.next);
  if (count === null) return null;
  const kept: Uint8Array[] = [];
  let at = count.next;
  for (let i = 0; i < count.value; i++) {
    const client = varUint(message, at);
    const clock = client === null ? null : varUint(message, client.next);
    const json = clock === null ? null : varUint(message, clock.next);
    // A state that runs past the end leaves `at` past it too, which the check after the loop refuses.
    if (client === null || json === null) return null;
    const end = json.next + json.value;
    if (!hide(client.value)) kept.push(message.subarray(at, end));
    at = end;
  }
  if (at !== message.length) return null;
  if (kept.length === count.value) return message;
  if (kept.length === 0) return null;
  const head: number[] = [];
  writeVarUint(head, kept.length);
  const bodyLength = head.length + kept.reduce((n, k) => n + k.length, 0);
  const prefix: number[] = [];
  writeVarUint(prefix, bodyLength);
  const out = new Uint8Array(type.next + prefix.length + bodyLength);
  out.set(message.subarray(0, type.next), 0);
  let write = type.next;
  for (const part of [Uint8Array.from(prefix), Uint8Array.from(head), ...kept]) {
    out.set(part, write);
    write += part.length;
  }
  return out;
}

/** The Yjs clients on each page whose presence a guest published, keyed by Hocuspocus's document. */
const guestClients = new WeakMap<object, Set<number>>();

/** Records whether a page's Yjs client is a guest's: called with each connection's own client, and again on a recheck. */
export function noteClient(document: object, clientId: number, guest: boolean): void {
  let clients = guestClients.get(document);
  if (guest) {
    if (clients === undefined) guestClients.set(document, (clients = new Set()));
    clients.add(clientId);
  } else clients?.delete(clientId);
}

/** What a connection's context says of it: its user, whether they are a guest, and the Yjs client it publishes. */
type PresenceContext = { userId?: unknown; guest?: unknown; clientId?: unknown } | null | undefined;

/** What a connection is sent of a presence message, or null for nothing. */
export function presenceFor(context: PresenceContext, document: object | null | undefined, message: Uint8Array): Uint8Array | null {
  if (!receivesPresence(context)) return null;
  if (context?.guest !== true) return message;
  const guests = document == null ? undefined : guestClients.get(document);
  if (guests === undefined || guests.size === 0) return message;
  return withoutClients(message, (clientId) => clientId !== context.clientId && guests.has(clientId));
}

/** A connection gets presence only if it belongs to a user. */
export const receivesPresence = (context: unknown): boolean => typeof (context as { userId?: unknown } | null | undefined)?.userId === "string";

let installed = false;

/** Installs the filter on Hocuspocus's Connection, once per process. */
export function keepPresenceFromUserless(): void {
  if (installed) return;
  installed = true;
  const send = Connection.prototype.send;
  Connection.prototype.send = function (this: Connection, message: Uint8Array) {
    if (isPresenceMessage(message)) {
      const filtered = presenceFor(this.context as PresenceContext, this.document, message);
      if (filtered === null) return;
      message = filtered;
    }
    send.call(this, message);
  };
}

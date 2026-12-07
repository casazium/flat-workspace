import { Connection, Document, MessageType, OutgoingMessage } from "@hocuspocus/server";
import { describe, expect, it } from "vitest";
import { isPresenceMessage, keepPresenceFromUserless, messageType, receivesPresence } from "./presence.ts";

/**
 * The outgoing presence filter on Hocuspocus's Connection (M2 PR 6b), without a server: a connection made the way
 * Hocuspocus makes one sends the page's current presence from its constructor, so the filter is checked there too.
 */

keepPresenceFromUserless();

/** A document with someone's presence on it, and what a connection to it was sent. */
function connect(context: Record<string, unknown>, withPresence = true) {
  const document = new Document("page-1");
  if (withPresence) document.awareness.setLocalState({ user: { id: "alice", name: "Alice" } });
  const sent: Uint8Array[] = [];
  const socket = { readyState: 1, send: (message: Uint8Array) => void sent.push(message), close: () => {} };
  const connection = new Connection(socket as never, {} as never, document, "socket-1", context);
  return { document, connection, sent };
}
const presenceSnapshot = (document: Document) => new OutgoingMessage(document.name).createAwarenessUpdateMessage(document.awareness).toUint8Array();
const stateless = (document: Document) => new OutgoingMessage(document.name).writeStateless("hello").toUint8Array();

describe("positive", () => {
  it("sends a member's connection the presence on the page as it opens, and later", () => {
    const { document, connection, sent } = connect({ userId: "bob" });
    expect(sent.map(messageType)).toEqual([MessageType.Awareness]);
    connection.send(presenceSnapshot(document));
    expect(sent).toHaveLength(2);
  });

  it("reads a message's type after its address", () => {
    const document = new Document("a page with a longer name, é and 日本");
    expect(messageType(presenceSnapshot(document))).toBe(MessageType.Awareness);
    expect(messageType(stateless(document))).toBe(MessageType.Stateless);
    expect(isPresenceMessage(presenceSnapshot(document))).toBe(true);
    expect(isPresenceMessage(stateless(document))).toBe(false);
  });
});

describe("negative", () => {
  it("sends a connection without a user no presence, at open or after, but everything else", () => {
    const { document, connection, sent } = connect({});
    expect(sent).toEqual([]);
    connection.send(presenceSnapshot(document));
    expect(sent).toEqual([]);
    connection.send(stateless(document));
    expect(sent.map(messageType)).toEqual([MessageType.Stateless]);
  });

  it("treats a user that isn't a string, and a missing context, as no user", () => {
    for (const context of [{ userId: 42 }, { userId: null }, { userId: undefined }, null, undefined]) {
      expect(receivesPresence(context), JSON.stringify(context)).toBe(false);
    }
    expect(receivesPresence({ userId: "u" })).toBe(true);
  });

  it("gives no type for a message too short to have one", () => {
    expect(messageType(new Uint8Array([]))).toBeNull();
    expect(messageType(new Uint8Array([5, 1, 2]))).toBeNull(); // an address longer than the message
    expect(messageType(new Uint8Array([0]))).toBeNull(); // an empty address and no type
    expect(isPresenceMessage(new Uint8Array([]))).toBe(false);
  });
});

describe("edge cases", () => {
  it("installs once, however often it is called", () => {
    const send = Connection.prototype.send;
    keepPresenceFromUserless();
    keepPresenceFromUserless();
    expect(Connection.prototype.send).toBe(send);
  });

  it("follows the context as it changes: a user removed later gets no more presence", () => {
    const { document, connection, sent } = connect({ userId: "bob" });
    delete (connection.context as { userId?: string }).userId;
    connection.send(presenceSnapshot(document));
    expect(sent).toHaveLength(1);
  });

  it("sends nothing at open to anyone when the page has no presence, and stops at an unending number", () => {
    expect(connect({ userId: "bob" }, false).sent).toEqual([]);
    expect(connect({}, false).sent).toEqual([]);
    // Continuation bits that never end: not a type, rather than a loop or a huge number.
    expect(messageType(new Uint8Array([0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))).toBeNull();
    // A type spread over two bytes still reads.
    expect(messageType(new Uint8Array([0, 0x81, 0x01]))).toBe(129);
  });
});

import { Server } from "@hocuspocus/server";
import { BODY, encodeDoc, jsonToYDoc, yDocToDoc } from "@workspace/editor";
import { generateDocument } from "@workspace/editor/fixtures";
import * as Y from "yjs";

/**
 * Local Hocuspocus server for Spike A's two-client test. Each room starts as the generated benchmark page.
 *
 * After every change the server validates the whole body and records rooms that became invalid.
 * This only detects bad updates; rejecting them before they spread is Spike C's job (server persistence).
 */
export type SpikeServer = {
  url: string;
  port: number;
  /** Rooms whose body failed validation after a change, with the reason. */
  invalid: { room: string; reason: string }[];
  stop: () => Promise<void>;
};

export type ServerOptions = { port?: number; seedBlocks?: number };

export async function startServer({ port = 0, seedBlocks = 200 }: ServerOptions = {}): Promise<SpikeServer> {
  if (!Number.isInteger(seedBlocks) || seedBlocks < 0) throw new RangeError("seedBlocks must be a non-negative integer");
  const invalid: SpikeServer["invalid"] = [];
  const server = new Server({
    port,
    quiet: true,
    stopOnSignals: false,
    async onLoadDocument({ document }) {
      if (seedBlocks > 0 && document.getXmlFragment(BODY).length === 0) {
        Y.applyUpdate(document, encodeDoc(jsonToYDoc(generateDocument({ blocks: seedBlocks, seed: 1 }))));
      }
      return document;
    },
    async onChange({ document, documentName }) {
      try {
        yDocToDoc(document);
      } catch (error) {
        invalid.push({ room: documentName, reason: (error as Error).message });
      }
    },
  });
  await server.listen();
  const actual = server.address.port;
  return {
    url: `ws://127.0.0.1:${actual}`,
    port: actual,
    invalid,
    stop: () => server.destroy(),
  };
}

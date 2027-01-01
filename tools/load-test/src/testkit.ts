import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { DEV_SECRET, issueToken } from "@workspace/tokens";
import type { Team } from "./teams.ts";

/**
 * For tests: a stand-in for the site. The API and row sync are canned, and can be told to fail; page bodies go to a real
 * page service. A change sent to the upload route goes out on every open row stream, as PowerSync would send it.
 */
export type Site = {
  url: string;
  requests: Array<{ method: string; path: string; headers: IncomingMessage["headers"]; body: string }>;
  /** Paths to answer with this status instead. */
  broken: Map<string, number>;
  /** Paths that are never answered. */
  hung: Set<string>;
  streams: Set<ServerResponse>;
  /** Changes are taken but never sent out. */
  silent: boolean;
  uploadStatus: string;
  tokenExpires: boolean;
  stop: () => Promise<void>;
};

export async function standIn(pagesUrl: string | null, team?: Team): Promise<Site> {
  const sockets = new Set<Socket>();
  let op = 1;
  const site: Omit<Site, "url" | "stop"> = { requests: [], broken: new Map(), hung: new Set(), streams: new Set(), silent: false, uploadStatus: "applied", tokenExpires: false };
  const json = (response: ServerResponse, value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  const server = createServer(async (request, response) => {
    const path = request.url!.split("?")[0]!;
    let body = "";
    for await (const chunk of request) body += chunk;
    site.requests.push({ method: request.method!, path, headers: request.headers, body });
    const broken = site.broken.get(path);
    if (broken !== undefined) return void response.writeHead(broken).end();
    if (site.hung.has(path)) return;
    const person = team?.people.find((p) => p.cookie === request.headers.cookie);
    if (path === "/api/session/token") return void json(response, { token: issueToken({ sub: person?.userId ?? "u_x", name: "Test" }, { secret: DEV_SECRET }) });
    if (path === "/api/powersync/token") return void json(response, { token: `rows-${person?.userId}` });
    if (path === "/api/search") return void json(response, { results: [] });
    if (path === "/api/sync/upload") {
      const { ops } = JSON.parse(body) as { ops: Array<{ table: string; id: string; data: unknown; metadata: string }> };
      const results = ops.map((o) => ({ opId: JSON.parse(o.metadata).opId, status: site.uploadStatus }));
      json(response, { results });
      if (!site.silent && site.uploadStatus === "applied") {
        for (const stream of site.streams) {
          for (const o of ops) stream.write(line({ data: { bucket: "b", data: [{ op_id: String(++op), op: "PUT", object_type: o.table, object_id: o.id, data: JSON.stringify(o.data) }] } }));
          stream.write(line({ checkpoint_complete: { last_op_id: String(op) } }));
        }
      }
      return;
    }
    if (path === "/powersync/sync/stream") {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(line({ checkpoint: { last_op_id: "1", buckets: [{ bucket: "b" }] } }));
      response.write(line({ data: { bucket: "b", data: [{ op_id: "1", op: "PUT", object_type: "page", object_id: "p", data: "{}" }] } }));
      response.write(line({ checkpoint_complete: { last_op_id: "1" } }));
      if (site.tokenExpires) {
        site.tokenExpires = false;
        return void response.end(line({ token_expires_in: 0 }));
      }
      site.streams.add(response);
      response.on("close", () => site.streams.delete(response));
      return;
    }
    json(response, {});
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    if (pagesUrl === null) return void socket.destroy();
    const on = connect(Number(new URL(pagesUrl).port), "127.0.0.1", () => {
      const headers = Object.entries(request.headers).map(([k, v]) => `${k}: ${v}`);
      on.write(`GET ${request.url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
      on.write(head);
      on.pipe(socket).pipe(on);
    });
    on.on("error", () => socket.destroy());
    on.on("close", () => socket.destroy());
    socket.on("error", () => on.destroy());
    socket.on("close", () => on.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(site, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}

export async function until(what: () => boolean, label: string, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!what()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

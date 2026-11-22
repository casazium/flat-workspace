import { startServer } from "../server.ts";

// Local Hocuspocus server for the two-browser e2e test. Usage: node src/server/bin.ts [port] [seedBlocks]
const server = await startServer({ port: Number(process.argv[2] ?? 4318), seedBlocks: Number(process.argv[3] ?? 200) });
console.log(`spike Hocuspocus server on ${server.url}`);

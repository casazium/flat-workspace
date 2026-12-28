import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AI_OFF } from "../app.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULTS, hintOf, keyOpens, makeProvider, modelOf, openKey, providerOf, sealKey, unavailable, whereTold } from "./settings.ts";

/** A workspace's AI settings read into what a request needs (M6 PR 1, decision 0079). */
const keyKey = randomBytes(32);
const deps = { config: { ...AI_OFF, managedKey: "sk-managed-0000000000000", keyKey }, ownHost: "app.example.com" };

describe("positive", () => {
  it("defaults to managed Claude Opus 5.5, on", () => {
    expect(DEFAULTS).toMatchObject({ aiEnabled: true, mode: "managed", model: null });
    expect(modelOf(DEFAULTS)).toBe("claude-opus-5-5");
    expect(unavailable(DEFAULTS, deps.config)).toBeNull();
  });

  it("makes a provider for every mode without reaching the network", () => {
    for (const mode of ["managed", "anthropic-key", "openai-key", "endpoint"] as const) {
      const provider = makeProvider(deps, mode, "sk-own", "https://llm.example.com/v1");
      expect(typeof provider.stream).toBe("function");
      expect(typeof provider.listModels).toBe("function");
    }
  });

  it("seals a key for one workspace and shows its last four characters", () => {
    const sealed = sealKey(keyKey, "w1", "sk-abcdef");
    expect(openKey(keyKey, "w1", sealed)).toBe("sk-abcdef");
    expect(hintOf("sk-abcdef")).toBe("cdef");
  });

  it("tells members where requests go in each mode", () => {
    expect(whereTold(DEFAULTS, "Acme")).toBe("Answers by Claude, through Acme's managed AI");
    expect(whereTold({ ...DEFAULTS, mode: "anthropic-key" }, "Acme")).toBe("Answers by Claude, through your workspace's own Anthropic key");
    expect(whereTold({ ...DEFAULTS, mode: "openai-key" }, "Acme")).toBe("Answers by OpenAI, through your workspace's own OpenAI key");
    expect(whereTold({ ...DEFAULTS, mode: "endpoint", endpointUrl: "https://llm.example.com:8443/v1" }, "Acme")).toBe("Answers by a model your admins chose, at llm.example.com:8443");
  });
});

describe("negative", () => {
  it("says why AI can't answer", () => {
    expect(unavailable({ ...DEFAULTS, aiEnabled: false }, deps.config)).toBe("off");
    expect(unavailable(DEFAULTS, AI_OFF)).toBe("not-set-up");
    expect(unavailable({ ...DEFAULTS, mode: "openai-key" }, { ...deps.config, keyKey: null })).toBe("not-set-up");
    expect(unavailable({ ...DEFAULTS, mode: "endpoint" }, { ...deps.config, keyKey: null })).toBeNull();
    expect(unavailable({ ...DEFAULTS, mode: "anthropic-key", keyBroken: true }, deps.config)).toBe("key-broken");
  });

  it("a key sealed for another workspace, or without the server's key, gives no provider", () => {
    const sealed = sealKey(keyKey, "w1", "sk-own");
    expect(providerOf(deps, "w2", { ...DEFAULTS, mode: "anthropic-key", sealedKey: sealed, keyHint: "-own" })).toBeNull();
    expect(providerOf({ ...deps, config: { ...deps.config, keyKey: null } }, "w1", { ...DEFAULTS, mode: "anthropic-key", sealedKey: sealed, keyHint: "-own" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("a saved key opens only where this server can open it, and says so as providerOf does", () => {
    const sealed = sealKey(keyKey, "w1", "sk-own-1234");
    const endpoint = { ...DEFAULTS, mode: "endpoint" as const, endpointUrl: "https://llm.example.com/v1", sealedKey: sealed };
    expect(keyOpens(deps.config, "w1", endpoint)).toBe(true);
    expect(keyOpens(deps.config, "w2", endpoint)).toBe(false);
    // AI_KEY_KEY taken away: the endpoint's saved key can't be sent, and every request would fail.
    const noKeyKey = { ...deps.config, keyKey: null };
    expect(keyOpens(noKeyKey, "w1", endpoint)).toBe(false);
    expect(providerOf({ ...deps, config: noKeyKey }, "w1", endpoint)).toBeNull();
    // The stand-in sends nothing anywhere, so it answers; an endpoint without a key, and managed AI, need none.
    expect(keyOpens({ ...noKeyKey, standin: true }, "w1", endpoint)).toBe(true);
    expect(keyOpens(noKeyKey, "w1", { ...endpoint, sealedKey: null })).toBe(true);
    expect(keyOpens(noKeyKey, "w1", DEFAULTS)).toBe(true);
  });

  it("an endpoint without a key gets a provider, and the stand-in answers in every mode when it is on", () => {
    expect(providerOf(deps, "w1", { ...DEFAULTS, mode: "endpoint", endpointUrl: "https://llm.example.com/v1" })).not.toBeNull();
    const standin = { ...deps, config: { ...AI_OFF, standin: true } };
    expect(unavailable(DEFAULTS, standin.config)).toBeNull();
    expect(unavailable({ ...DEFAULTS, mode: "anthropic-key" }, standin.config)).toBeNull();
    expect(providerOf(standin, "w1", { ...DEFAULTS, mode: "anthropic-key", sealedKey: Buffer.alloc(40), keyHint: "abcd" })).not.toBeNull();
  });

  it("an endpoint address that can't be read is named as such", () => {
    expect(whereTold({ ...DEFAULTS, mode: "endpoint", endpointUrl: null }, "Acme")).toBe("Answers by a model your admins chose, at an address that can't be read");
  });

  it("a key shorter than four characters is shown whole", () => {
    expect(hintOf("abc")).toBe("abc");
  });
});

describe("edge cases: the longest an own endpoint may take", () => {
  it("is the usual one unless a longer is given, for the connection and the answer alike", async () => {
    // Slower than the short clock, quicker than the long one: only that one lets it finish.
    const server = createServer((_req, res) => void setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "small", object: "model", created: 1, owned_by: "me" }] })), 400));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const near = { ...deps, config: { ...deps.config, privateEndpoints: true, endpointPorts: [port] } };
    const endpoint = { ...DEFAULTS, mode: "endpoint" as const, endpointUrl: `http://127.0.0.1:${port}/v1` };
    const models = (ms?: number) => providerOf(near, "w1", endpoint, ms)!.listModels(new AbortController().signal);
    try {
      await expect(models(100)).rejects.toThrow();
      expect(await models(5_000)).toEqual(["small"]);
      expect(await models()).toEqual(["small"]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

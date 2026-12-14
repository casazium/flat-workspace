import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AI_OFF } from "../app.ts";
import { DEFAULTS, hintOf, makeProvider, modelOf, openKey, providerOf, sealKey, unavailable, whereTold } from "./settings.ts";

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

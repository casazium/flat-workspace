// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, type AiOwn, type AiSettings, type AiSettingsChange } from "../workspace/api.ts";
import { AiScreen, dollars, microsOf, type AiScreenProps } from "./AiScreen.tsx";

/** The AI screen beside Members (M6 PR 1): switching AI, where it runs, own keys, the model, limits and the month. */
afterEach(cleanup);

const MONTH = { month: "2026-12-01", spentMicros: 1_234_567, reservedMicros: 0, requests: 3, byPerson: [{ userId: "u1", name: "Ada", spentMicros: 1_234_567, requests: 2 }, { userId: null, name: null, spentMicros: 0, requests: 1 }], byFeature: [] };
const BASE: AiSettings = {
  aiEnabled: true,
  mcpEnabled: false,
  mode: "managed",
  model: "claude-opus-5-5",
  keyHint: null,
  endpointUrl: null,
  keyBroken: false,
  monthlyCapMicros: null,
  personCapMicros: null,
  serverCapMicros: 10_000_000,
  billed: false,
  paymentFailing: false,
  paidDefaultMicros: 50_000_000,
  paidMaxMicros: 500_000_000,
  managedAvailable: true,
  managedOnPlan: true,
  ownKeysAvailable: true,
  claudeModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  month: MONTH,
};

function setup(start: AiSettings | Error = BASE, over: Partial<AiScreenProps> = {}) {
  const calls: string[] = [];
  let now = start instanceof Error ? BASE : start;
  const props: AiScreenProps = {
    workspaceName: "Studio",
    settings: async () => {
      if (start instanceof Error) throw start;
      return now;
    },
    save: async (change: AiSettingsChange) => {
      calls.push(`save ${JSON.stringify(change)}`);
      now = { ...now, ...change } as AiSettings;
      return now;
    },
    check: async (own: AiOwn) => {
      calls.push(`check ${JSON.stringify(own)}`);
      return ["gpt-x", "gpt-y"];
    },
    saveKey: async (own) => {
      calls.push(`key ${JSON.stringify(own)}`);
      now = { ...now, mode: own.mode, model: own.model, keyHint: own.key === undefined ? null : own.key.slice(-4), endpointUrl: own.endpointUrl ?? null };
      return now;
    },
    forgetKey: async () => {
      calls.push("forget");
      now = { ...now, mode: "managed", keyHint: null, endpointUrl: null, model: "claude-opus-5-5" };
      return now;
    },
    csv: async (month) => (calls.push(`csv ${month}`), "a,b\n"), models: async () => (calls.push("models"), ["llama", "qwen"]), saveModel: async (model) => (calls.push(`model ${model}`), (now = { ...now, model })),
    download: (name, text) => void calls.push(`download ${name} ${JSON.stringify(text)}`),
    ...over,
  };
  return { calls, ...render(<AiScreen {...props} />) };
}
const radio = (name: RegExp) => screen.getByRole("radio", { name }) as HTMLInputElement;

describe("positive", () => {
  it("shows managed AI, its model, the server's cap and the month by person", async () => {
    const { container } = setup();
    await screen.findByText(/Where AI runs/);
    expect((screen.getByRole("checkbox", { name: "AI for Studio" }) as HTMLInputElement).checked).toBe(true);
    expect(radio(/Managed by us/).checked).toBe(true);
    expect((screen.getByRole("combobox", { name: "Model" }) as HTMLSelectElement).value).toBe("claude-opus-5-5");
    expect(container.textContent).toContain("This server allows managed AI at most $10.00 a month for a workspace.");
    expect(container.textContent).toContain("$1.24 of $10.00 in 3 requests.");
    expect(screen.getByRole("cell", { name: "A deleted account" })).toBeTruthy();
  });

  it("switches AI off, and chooses a cheaper model", async () => {
    const { calls } = setup();
    fireEvent.click(await screen.findByRole("checkbox", { name: "AI for Studio" }));
    await waitFor(() => expect(calls).toEqual(['save {"aiEnabled":false}']));
    fireEvent.change(screen.getByRole("combobox", { name: "Model" }), { target: { value: "claude-haiku-5-5" } });
    await screen.findByText("Model saved.");
    expect(calls.at(-1)).toBe('save {"model":"claude-haiku-5-5"}');
  });

  it("switches MCP on and off on its own, apart from AI, telling the workspace each time it's saved", async () => {
    let told = 0;
    const { calls } = setup(BASE, { changed: () => void told++ });
    const mcp = (await screen.findByRole("checkbox", { name: "Let members connect their own AI tools" })) as HTMLInputElement;
    expect(mcp.checked).toBe(false);
    // Its hint is read with it: turning it off stops every token.
    expect(document.getElementById(mcp.getAttribute("aria-describedby")!)!.textContent).toMatch(/Turned off, every key and connected app here stops at once/);
    fireEvent.click(mcp);
    await waitFor(() => expect(calls).toEqual(['save {"mcpEnabled":true}']));
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "Let members connect their own AI tools" }) as HTMLInputElement).checked).toBe(true));
    // AI stays as it was.
    expect((screen.getByRole("checkbox", { name: "AI for Studio" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Let members connect their own AI tools" }));
    await waitFor(() => expect(calls).toEqual(['save {"mcpEnabled":true}', 'save {"mcpEnabled":false}']));
    // Told after each save, not when the screen first loaded.
    await waitFor(() => expect(told).toBe(2));
  });

  it("checks an own OpenAI key, lets one of its models be chosen, and saves it", async () => {
    const { calls, container } = setup();
    await screen.findByText(/Where AI runs/);
    fireEvent.click(radio(/Your own OpenAI key/));
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: " sk-own-1234 " } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    const model = (await screen.findByRole("combobox", { name: "Model" })) as HTMLSelectElement;
    expect([...model.options].map((o) => o.value)).toEqual(["gpt-x", "gpt-y"]);
    fireEvent.change(model, { target: { value: "gpt-y" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved. Requests go there from now on.");
    expect(calls).toEqual(['check {"mode":"openai-key","key":"sk-own-1234"}', 'key {"mode":"openai-key","key":"sk-own-1234","model":"gpt-y"}']);
    expect(container.textContent).toContain("Using the workspace's key ending in 1234.");
    expect(container.textContent).toContain("Costs aren't known for this provider");
    expect(container.textContent).not.toContain("sk-own");
  });

  it("saves an endpoint without a key, and goes back to managed once it's confirmed", async () => {
    const { calls, container } = setup();
    await screen.findByText(/Where AI runs/);
    fireEvent.click(radio(/Another AI service/));
    fireEvent.change(screen.getByLabelText("The service's address"), { target: { value: "https://llm.example.com/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await screen.findByText(/Requests go to/);
    expect(container.textContent).toContain("Requests go to https://llm.example.com/v1.");
    fireEvent.click(radio(/Managed by us/));
    // It forgets the key, which is never shown again.
    expect(screen.getByRole("button", { name: "Use managed AI" }).className).toBe("danger");
    fireEvent.click(screen.getByRole("button", { name: "Use managed AI" }));
    await screen.findByText("Back to managed AI.");
    expect(calls.slice(-1)).toEqual(["forget"]);
    expect(calls[0]).toBe('check {"mode":"endpoint","endpointUrl":"https://llm.example.com/v1"}');
  });

  it("saves limits in dollars, and downloads the month", async () => {
    const { calls } = setup();
    fireEvent.change(await screen.findByLabelText(/for the workspace/), { target: { value: "$25.5" } });
    fireEvent.change(screen.getByLabelText(/for each person/), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await screen.findByText("Limits saved.");
    expect(calls).toEqual(['save {"monthlyCapMicros":25500000,"personCapMicros":3000000}']);
    fireEvent.click(screen.getByRole("button", { name: "Download as CSV" }));
    await waitFor(() => expect(calls.slice(-2)).toEqual(["csv 2026-12", 'download ai-usage-2026-12.csv "a,b\\n"']));
  });
});

describe("positive, paid AI (M7 PR 3)", () => {
  it("tells a paying workspace's admins that managed AI is billed, up to what limit, and the most it can be", async () => {
    setup({ ...BASE, billed: true, serverCapMicros: 50_000_000 });
    expect((await screen.findByText(/billed to this workspace/)).textContent).toBe(
      "Managed AI is billed to this workspace at cost plus 10%, up to $50.00 a month: the workspace limit above, or $50.00 without one. The most it can be is $500.00; write to us for more.",
    );
    expect(screen.queryByText(/This server allows managed AI at most/)).toBeNull();
  });
});

describe("negative, paid AI", () => {
  it("says nothing about billing to a workspace we pay for, or one on its own key", async () => {
    setup(BASE);
    expect(await screen.findByText("This server allows managed AI at most $10.00 a month for a workspace.")).toBeTruthy();
    expect(screen.queryByText(/billed to this workspace/)).toBeNull();
  });
});

describe("edge cases, paid AI", () => {
  it("shows the limit in force when a payment is failing, below what the admins set", async () => {
    setup({ ...BASE, billed: true, paymentFailing: true, monthlyCapMicros: 200_000_000, serverCapMicros: 50_000_000 });
    expect((await screen.findByText(/last payment failed/)).textContent).toBe(
      "The workspace's last payment failed, so managed AI is held to $50.00 a month until it is paid, whatever the limit above says. Owners can update the card in Settings, under Billing.",
    );
    expect(screen.queryByText(/billed to this workspace/)).toBeNull();
  });
});

describe("negative", () => {
  it("says when the settings can't be read, offline and otherwise", async () => {
    setup(new ApiError(0, "can't reach the server"));
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing the AI settings needs a connection. Try again once you're online.");
    cleanup();
    setup(new ApiError(403, "only owners and admins manage AI"));
    expect((await screen.findByRole("alert")).textContent).toBe("Seeing the AI settings didn't work: only owners and admins manage AI");
  });

  it("a refused MCP switch says so, leaves the switch as it was and tells the workspace nothing", async () => {
    let told = 0;
    setup(BASE, {
      changed: () => void told++,
      save: async () => {
        throw new ApiError(403, "only owners and admins manage AI");
      },
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "Let members connect their own AI tools" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Changing that didn't work: only owners and admins manage AI");
    expect(told).toBe(0);
    expect((screen.getByRole("checkbox", { name: "Let members connect their own AI tools" }) as HTMLInputElement).checked).toBe(false);
  });

  it("refuses a limit that isn't dollars, and shows a key the provider refused", async () => {
    const { calls } = setup(BASE, {
      check: async () => {
        throw new ApiError(400, "the provider refused that key");
      },
    });
    fireEvent.change(await screen.findByLabelText(/for the workspace/), { target: { value: "ten" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Write each limit as dollars/);
    expect(calls).toEqual([]);
    fireEvent.click(radio(/Your own Anthropic key/));
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "sk-bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Checking didn't work: the provider refused that key");
  });

  it("shows options this server can't offer as unavailable, and a broken key", async () => {
    setup({ ...BASE, mode: "anthropic-key", keyHint: "abcd", keyBroken: true, managedAvailable: false, ownKeysAvailable: false });
    expect((await screen.findByRole("alert")).textContent).toMatch(/no longer takes this workspace's key/);
    expect(radio(/Managed by us/).disabled).toBe(true);
    expect(radio(/Your own OpenAI key/).disabled).toBe(true);
    expect(radio(/Another AI service/).disabled).toBe(false);
  });

  it("says why an endpoint can't be given a key when the server can't keep one", async () => {
    setup({ ...BASE, ownKeysAvailable: false });
    await screen.findByText(/Where AI runs/);
    fireEvent.click(radio(/Another AI service/));
    expect(screen.queryByLabelText(/Key/)).toBeNull();
    expect(screen.getByText(/Keys can't be saved here: whoever runs this server hasn't set that up/)).toBeTruthy();
    expect(screen.queryByText(/kept sealed on the server/)).toBeNull();
  });
});

describe("edge cases", () => {
  it("on a plan without managed AI, says AI is off until a key or endpoint is set, and offers managed AI as not on the plan (M7 PR 1)", async () => {
    setup({ ...BASE, managedOnPlan: false });
    expect((await screen.findByRole("alert")).textContent).toMatch(/^The workspace's plan has no managed AI, so AI is off/);
    const managed = radio(/Managed/) as HTMLInputElement;
    expect(managed.disabled).toBe(true);
    expect(managed.closest("label")!.textContent).toContain("(not on the workspace's plan)");
    cleanup();
    setup({ ...BASE, managedOnPlan: false, mode: "endpoint", endpointUrl: "https://models.test/v1" });
    await screen.findByText(/Where AI runs/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads dollars as millionths, and never shows a cost lower than it is", () => {
    expect([microsOf(""), microsOf(" "), microsOf("0"), microsOf("0.01"), microsOf("$12.50"), microsOf("999999999.99")]).toEqual([null, null, 0, 10_000, 12_500_000, 999_999_999_990_000]);
    for (const bad of ["1.234", "-1", "1e3", "ten", "1,000", "1234567890"]) expect(microsOf(bad), bad).toBeUndefined();
    expect([dollars(0), dollars(1), dollars(10_000), dollars(10_001), dollars(1_234_567)]).toEqual(["$0.00", "$0.01", "$0.01", "$0.02", "$1.24"]);
  });

  it("an own key's cap is the admins' alone, and a check finding no model says so", async () => {
    const { container } = setup({ ...BASE, mode: "anthropic-key", keyHint: "abcd", monthlyCapMicros: 50_000_000 }, { check: async () => [] });
    await screen.findByText(/Where AI runs/);
    expect(container.textContent).toContain("of $50.00");
    expect(container.textContent).not.toContain("This server allows");
    fireEvent.click(radio(/Your own OpenAI key/));
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "sk" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect((await screen.findByRole("alert")).textContent).toBe("It works, but offers no model to use.");
  });

  it("cancelling a key or a move back to managed changes nothing", async () => {
    const { calls } = setup({ ...BASE, mode: "openai-key", keyHint: "wxyz", model: "gpt-x" });
    await screen.findByText(/key ending in wxyz/);
    fireEvent.click(radio(/Managed by us/));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(radio(/Your own OpenAI key/).checked).toBe(true);
    fireEvent.click(radio(/Your own Anthropic key/));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(radio(/Your own OpenAI key/).checked).toBe(true);
    expect(calls).toEqual([]);
    expect(screen.getByText(/Model: gpt-x/)).toBeTruthy();
  });

  it("an empty month has no table, and one request is said so", async () => {
    const { container } = setup({ ...BASE, month: { ...MONTH, requests: 1, spentMicros: 5, reservedMicros: 20_000, byPerson: [] } });
    await screen.findByText(/This month/);
    expect(container.querySelector("table")).toBeNull();
    expect(container.textContent).toContain("$0.01 of $10.00 in 1 request, $0.02 of it held for answers still being written.");
  });
});

describe("the look (decision 0126)", () => {
  const mains = () => [...document.querySelectorAll("button.primary")].map((b) => b.textContent);

  it("has a first-level title, also when the settings can't be read", async () => {
    setup();
    await screen.findByText(/Where AI runs/);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("AI");
    cleanup();
    setup(new ApiError(500, "internal error"));
    await screen.findByRole("alert");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("AI");
  });

  it("the main button of an own key is Check, then Save once there's a model to save", async () => {
    setup();
    await screen.findByText(/Where AI runs/);
    expect(mains()).toEqual([]);
    fireEvent.click(radio(/Your own OpenAI key/));
    expect(mains()).toEqual(["Check"]);
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "sk-own-1234" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByRole("button", { name: "Save" });
    expect(mains()).toEqual(["Save"]);
  });
});

/** A workspace on its own service, with a key. */
const SERVICE: AiSettings = { ...BASE, mode: "endpoint", model: "llama", keyHint: "7777", endpointUrl: "https://llm.example.com/v1" };
const change = () => screen.findByRole("button", { name: "Change model" });

describe("positive: another model for the service in use", () => {
  it("lists what it offers with the one in use chosen, and saves another without asking for the key", async () => {
    let told = 0;
    const { calls, container } = setup(SERVICE, { changed: () => void told++ });
    fireEvent.click(await change());
    const model = (await screen.findByRole("combobox", { name: "Model" })) as HTMLSelectElement;
    expect([model.value, [...model.options].map((o) => o.value)]).toEqual(["llama", ["llama", "qwen"]]);
    expect(document.activeElement).toBe(model);
    expect(screen.queryByLabelText(/^Key/)).toBeNull();
    fireEvent.change(model, { target: { value: "qwen" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Model saved.");
    expect(calls).toEqual(["models", "model qwen"]);
    expect(told).toBe(1);
    expect(container.textContent).toContain("Model: qwen");
    expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
  });

  it("opens the setup of the service in use, its address filled in, and of a key in use", async () => {
    setup(SERVICE);
    fireEvent.click(await screen.findByRole("button", { name: "Change the address or key" }));
    expect((screen.getByLabelText("The service's address") as HTMLInputElement).value).toBe("https://llm.example.com/v1");
    expect(screen.queryByRole("button", { name: "Change model" })).toBeNull();
    cleanup();
    setup({ ...BASE, mode: "anthropic-key", keyHint: "1234" });
    fireEvent.click(await screen.findByRole("button", { name: "Change the key" }));
    expect((screen.getByLabelText("Key") as HTMLInputElement).value).toBe("");
  });
});

describe("negative: another model for the service in use", () => {
  it("says why the models can't be had, and keeps the button to try again", async () => {
    let fails = true;
    const { calls } = setup(SERVICE, { models: async () => (fails ? Promise.reject(new ApiError(400, "the provider refused the saved key: save a new one")) : ["qwen"]) });
    fireEvent.click(await change());
    expect((await screen.findByRole("alert")).textContent).toBe("Looking up the models didn't work: the provider refused the saved key: save a new one");
    expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
    fails = false;
    fireEvent.click(await change());
    // The model in use is gone from the service: the first it offers is chosen, not saved.
    expect(((await screen.findByRole("combobox", { name: "Model" })) as HTMLSelectElement).value).toBe("qwen");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Model saved.");
    expect(calls).toEqual(["model qwen"]);
  });

  it("keeps the choice open when saving fails", async () => {
    setup(SERVICE, { saveModel: async () => Promise.reject(new ApiError(0, "offline")) });
    fireEvent.click(await change());
    fireEvent.change(await screen.findByRole("combobox", { name: "Model" }), { target: { value: "qwen" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Choosing the model needs a connection. Try again once you're online.");
    expect((screen.getByRole("combobox", { name: "Model" }) as HTMLSelectElement).value).toBe("qwen");
  });

  it("isn't there for managed AI, which has its own list", async () => {
    setup();
    await screen.findByRole("combobox", { name: "Model" });
    for (const name of ["Change model", "Change the key", "Change the address or key"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });
});

describe("edge cases: another model for the service in use", () => {
  it("says when it offers none", async () => {
    setup(SERVICE, { models: async () => [] });
    fireEvent.click(await change());
    expect((await screen.findByRole("alert")).textContent).toContain("It offers no model to use.");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(await change()).toBeTruthy();
  });

  it("starts from the model in use, wherever it is in the list", async () => {
    setup({ ...SERVICE, model: "qwen" });
    fireEvent.click(await change());
    expect(((await screen.findByRole("combobox", { name: "Model" })) as HTMLSelectElement).value).toBe("qwen");
  });

  it("Cancel saves nothing, and choosing where AI runs closes the choice", async () => {
    const { calls } = setup(SERVICE);
    fireEvent.click(await change());
    fireEvent.change(await screen.findByRole("combobox", { name: "Model" }), { target: { value: "qwen" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText(/Model: llama/)).toBeTruthy();
    fireEvent.click(await change());
    await screen.findByRole("combobox", { name: "Model" });
    fireEvent.click(radio(/Managed by us/));
    expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change model" })).toBeNull();
    expect(calls).toEqual(["models", "models"]);
  });
});

describe("positive: where the keyboard goes", () => {
  it("goes back to Change model after Save, Cancel and Close, and to the first field of the setup", async () => {
    let offered = ["llama", "qwen"];
    setup(SERVICE, { models: async () => offered });
    for (const button of ["Save", "Cancel"]) {
      fireEvent.click(await change());
      await screen.findByRole("combobox", { name: "Model" });
      fireEvent.click(screen.getByRole("button", { name: button }));
      await waitFor(() => expect(document.activeElement?.textContent).toBe("Change model"));
    }
    offered = [];
    fireEvent.click(await change());
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(await change());
    fireEvent.click(screen.getByRole("button", { name: "Change the address or key" }));
    expect(document.activeElement).toBe(screen.getByLabelText("The service's address"));
    cleanup();
    setup({ ...SERVICE, mode: "openai-key", endpointUrl: null });
    fireEvent.click(await screen.findByRole("button", { name: "Change the key" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Key"));
  });
});

describe("negative: the service changed meanwhile", () => {
  it("shows what another admin saved, and closes the choice, so nothing is chosen for it unseen", async () => {
    const other: AiSettings = { ...SERVICE, endpointUrl: "https://other.example.com/v1", model: "phi" };
    let reads = 0;
    const { container } = setup(SERVICE, { settings: async () => (reads++ === 0 ? SERVICE : other), saveModel: async () => Promise.reject(new ApiError(409, "the key or service was changed meanwhile: look at it again")) });
    fireEvent.click(await change());
    await screen.findByRole("combobox", { name: "Model" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("changed meanwhile");
    expect(container.textContent).toContain("https://other.example.com/v1");
    expect(container.textContent).toContain("Model: phi");
    expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
  });

  it("Cancel takes a failed save's message with it", async () => {
    setup(SERVICE, { saveModel: async () => Promise.reject(new ApiError(400, "gone")) });
    fireEvent.click(await change());
    await screen.findByRole("combobox", { name: "Model" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("edge cases: what is kept and what isn't", () => {
  it("says the saved key must be entered again, until it is, and only for a service that had one", async () => {
    setup(SERVICE);
    fireEvent.click(await screen.findByRole("button", { name: "Change the address or key" }));
    expect(screen.getByText(/The saved key, ending in 7777, isn't kept/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Key/), { target: { value: "sk-new" } });
    expect(screen.queryByText(/isn't kept/)).toBeNull();
    fireEvent.click(radio(/Your own OpenAI key/));
    expect(screen.queryByText(/isn't kept/)).toBeNull();
    cleanup();
    setup({ ...SERVICE, keyHint: null });
    fireEvent.click(await screen.findByRole("button", { name: "Change the address or key" }));
    expect(screen.queryByText(/isn't kept/)).toBeNull();
  });

  it("keeps a limit typed but not saved while a model is saved, and shows saved limits as saved", async () => {
    setup({ ...SERVICE, monthlyCapMicros: 10_000_000, personCapMicros: null });
    const monthly = (await screen.findByLabelText(/for the workspace/)) as HTMLInputElement;
    fireEvent.change(monthly, { target: { value: "25" } });
    fireEvent.click(await change());
    await screen.findByRole("combobox", { name: "Model" });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Model saved.");
    expect(monthly.value).toBe("25");
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await screen.findByText("Limits saved.");
    expect(monthly.value).toBe("25.00");
  });

  it("offers no change of key where keys can't be saved", async () => {
    setup({ ...BASE, mode: "anthropic-key", keyHint: "1234", ownKeysAvailable: false });
    await screen.findByText(/Using the workspace's key/);
    expect(screen.queryByRole("button", { name: "Change the key" })).toBeNull();
  });
});

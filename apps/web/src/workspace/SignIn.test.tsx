// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "./api.ts";
import { cleanCode, codeProblem, SignIn, type SignInProps } from "./SignIn.tsx";

afterEach(cleanup);

function setup(over: Partial<SignInProps["api"]> = {}) {
  const calls: string[] = [];
  let signedIn = 0;
  const api: SignInProps["api"] = {
    requestCode: async (email) => void calls.push(`code ${email}`),
    signIn: async (email, code) => void calls.push(`sign in ${email} ${code}`),
    signInMethods: async () => ({ code: true, google: false }),
    googleUrl: async () => "https://accounts.google.com/",
    ...over,
  };
  render(<SignIn api={api} title="Sign in" intro={<p>Hello</p>} onSignedIn={() => signedIn++} next="workspace" />);
  return { calls, signedIn: () => signedIn };
}
const email = (value: string) => {
  fireEvent.change(screen.getByLabelText("Email"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Send code" }));
};
const code = async (value: string) => {
  fireEvent.change(await screen.findByLabelText("Sign-in code"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
};

describe("positive", () => {
  it("asks for a code for the trimmed address, then signs in with it", async () => {
    const { calls, signedIn } = setup();
    expect(screen.getByText("Hello")).toBeTruthy();
    email("  ada@example.test ");
    expect((await screen.findByText("ada@example.test")).tagName).toBe("STRONG");
    // Read on a real iPhone: "a 8-digit code". Said without an article that depends on the number.
    expect(screen.getByText(/can sign in here/).textContent).toBe("If ada@example.test can sign in here, a code of 8 digits is on its way to it. It works once, for a few minutes.");
    await code("12345678");
    await waitFor(() => expect(signedIn()).toBe(1));
    expect(calls).toEqual(["code ada@example.test", "sign in ada@example.test 12345678"]);
  });

  it("sends a new code on request, and goes back to change the address", async () => {
    const { calls } = setup();
    email("ada@example.test");
    await screen.findByLabelText("Sign-in code");
    fireEvent.click(screen.getByRole("button", { name: "Send a new code" }));
    expect((await screen.findByRole("status")).textContent).toBe("A new code is on its way.");
    fireEvent.click(screen.getByRole("button", { name: "Use a different address" }));
    email("grace@example.test");
    await screen.findByLabelText("Sign-in code");
    expect(calls).toEqual(["code ada@example.test", "code ada@example.test", "code grace@example.test"]);
  });
});

describe("negative", () => {
  it("checks the address and the code's shape before asking the server", async () => {
    const { calls } = setup();
    for (const bad of ["", "ada", "ada@", "a b@c.test"]) {
      email(bad);
      expect((await screen.findByRole("alert")).textContent, bad).toBe("Enter your email address.");
    }
    email("ada@example.test");
    for (const bad of ["1234567", "123456789", "abcdefgh"]) {
      await code(bad);
      expect((await screen.findByRole("alert")).textContent, bad).toBe("Enter the 8-digit code from the email.");
    }
    expect(calls).toEqual(["code ada@example.test"]);
  });

  it("shows a refused code request and stays on the address step", async () => {
    setup({ requestCode: async () => Promise.reject(new ApiError(429, "too many codes asked for this address; try again in 60 minutes")) });
    email("ada@example.test");
    expect((await screen.findByRole("alert")).textContent).toBe("too many codes asked for this address; try again in 60 minutes");
    expect((screen.getByRole("button", { name: "Send code" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("words wrong, expired and overused codes", () => {
    expect(codeProblem(new ApiError(400, "Invalid OTP", "INVALID_OTP"))).toMatch(/isn't right/);
    expect(codeProblem(new ApiError(400, "OTP expired", "OTP_EXPIRED"))).toMatch(/Send a new one/);
    expect(codeProblem(new ApiError(403, "Too many attempts", "TOO_MANY_ATTEMPTS"))).toMatch(/Send a new one/);
    expect(codeProblem(new ApiError(0, "can't reach the server"))).toMatch(/Can't reach the server/);
    expect(codeProblem(new ApiError(503, "sign-in by code isn't set up on this server yet"))).toBe("sign-in by code isn't set up on this server yet");
    expect(codeProblem(new Error("boom"))).toBe("boom");
  });
});

describe("edge cases", () => {
  it("accepts a code pasted with spaces or a dash", async () => {
    const { calls } = setup();
    email("ada@example.test");
    await code(" 1234-5678 ");
    await waitFor(() => expect(calls.at(-1)).toBe("sign in ada@example.test 12345678"));
    expect(cleanCode("1 2 3 4 - 5 6 7 8")).toBe("12345678");
    expect(cleanCode("")).toBe("");
  });

  it("clears an old message when sending a new code fails, and keeps the code step", async () => {
    let fail = false;
    setup({ requestCode: async () => (fail ? Promise.reject(new ApiError(429, "too many tries; try again in 42 seconds")) : undefined) });
    email("ada@example.test");
    await screen.findByLabelText("Sign-in code");
    fail = true;
    fireEvent.click(screen.getByRole("button", { name: "Send a new code" }));
    expect((await screen.findByRole("alert")).textContent).toBe("too many tries; try again in 42 seconds");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByLabelText("Sign-in code")).toBeTruthy();
  });

  it("says what to do when no code comes: spam, then the invite link", async () => {
    setup();
    email("ada@example.test");
    await screen.findByLabelText("Sign-in code");
    expect(screen.getByText(/Look in your spam folder\. If you're new here, open the invite link/)).toBeTruthy();
  });

  it("asks nothing of the server when a check before the code refuses", async () => {
    const calls: string[] = [];
    render(
      <SignIn
        api={{ requestCode: async (e) => void calls.push(`code ${e}`), signIn: async () => {}, signInMethods: async () => ({ code: true, google: false }), googleUrl: async () => "" }}
        title="Join"
        onSignedIn={() => {}}
        next="invite"
        beforeCode={async () => {
          throw new Error("closed");
        }}
        noCodeHint="custom hint"
      />,
    );
    email("ada@example.test");
    expect((await screen.findByRole("alert")).textContent).toBe("closed");
    expect(calls).toEqual([]);
  });

  it("accepts an address with Unicode and a long local part", async () => {
    const { calls } = setup();
    const address = `${"é".repeat(60)}@exämple.test`;
    email(address);
    await screen.findByLabelText("Sign-in code");
    expect(calls).toEqual([`code ${address}`]);
  });
});

/** The filled buttons on screen: one main step at a time (decision 0126). */
const mains = () => [...document.querySelectorAll("button.primary")].map((b) => b.textContent);

describe("positive, the look", () => {
  it("names the product once on both steps, with one main button on each", async () => {
    setup();
    expect(screen.getAllByText("Decklepad")).toHaveLength(1);
    expect(mains()).toEqual(["Send code"]);
    email("ada@example.test");
    await screen.findByLabelText("Sign-in code");
    expect(screen.getAllByText("Decklepad")).toHaveLength(1);
    expect(mains()).toEqual(["Sign in"]);
  });
});

describe("edge cases, the look", () => {
  it("Google is the main button only where it's the one way in", async () => {
    setup({ signInMethods: async () => ({ code: true, google: true }) });
    await screen.findByRole("button", { name: /Google/ });
    expect(mains()).toEqual(["Send code"]);
    cleanup();
    setup({ signInMethods: async () => ({ code: false, google: true }) });
    await waitFor(() => expect(mains()).toEqual([screen.getByRole("button", { name: /Google/ }).textContent]));
  });
});

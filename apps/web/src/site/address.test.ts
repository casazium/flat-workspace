import { describe, expect, it } from "vitest";
import { APP_URL, appOrigin } from "./address.ts";

describe("positive", () => {
  it("takes the app's address as an origin, whichever way its end is written", () => {
    expect(appOrigin("https://app.example.com")).toBe("https://app.example.com");
    expect(appOrigin("https://app.example.com/")).toBe("https://app.example.com");
  });

  it("is no address at all for \"none\": the app isn't open yet, and nothing links to it", () => {
    expect(appOrigin("none")).toBeNull();
    expect(appOrigin(" none ")).toBeNull();
  });

  it("allows plain HTTP for localhost only, for development", () => {
    expect(appOrigin("http://localhost:4320")).toBe("http://localhost:4320");
    expect(() => appOrigin("http://app.example.com")).toThrow("VITE_APP_URL");
  });
});

describe("negative", () => {
  it.each(["app.example.com", "javascript:alert(1)", "ftp://app.example.com", "https://app.example.com/pricing", "https://app.example.com/?a=1", "https://app.example.com/#x", "https://user:secret@app.example.com", "http://localhost.example.com", "None", "null"])("refuses %s, so a wrong address fails the build", (given) => {
    expect(() => appOrigin(given)).toThrow("VITE_APP_URL must be the app's address alone");
  });

  it("doesn't repeat what it was given, which could hold a password", () => {
    expect(() => appOrigin("https://user:secret@app.example.com")).toThrow(/^(?!.*secret)/);
  });
});

describe("edge cases", () => {
  it("is production's app when unset, empty or blank, as an unset build argument arrives", () => {
    for (const given of [undefined, "", "  "]) expect(appOrigin(given)).toBe(APP_URL);
  });

  it("trims spaces, lowercases the host and drops the usual port", () => {
    expect(appOrigin(" https://App.Example.com:443 ")).toBe("https://app.example.com");
    expect(appOrigin("https://app.example.com:8443")).toBe("https://app.example.com:8443");
  });
});

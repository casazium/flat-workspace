// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { isLegalPath, LEGAL_TEXT, LegalPage, PRIVACY_PATH, TERMS_PATH } from "./LegalPage.tsx";

/** The public beta terms and privacy notice (decision 0107). */

afterEach(cleanup);

const longDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

describe("positive", () => {
  it("serves the terms at /terms and the notice at /privacy, without signing in, each linking to the other", () => {
    render(<App path={TERMS_PATH} search="" />);
    expect(screen.getByRole("heading", { level: 1, name: /beta terms/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Privacy notice" }).getAttribute("href")).toBe(PRIVACY_PATH);
    cleanup();
    render(<App path={PRIVACY_PATH} search="" />);
    expect(screen.getByRole("heading", { level: 1, name: /privacy notice/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Beta terms" }).getAttribute("href")).toBe(TERMS_PATH);
    expect(screen.getByRole("link", { name: "Open-source licenses" }).getAttribute("href")).toBe("/licenses.txt");
  });

  it("dates the terms with the version everyone accepts, so a change to one means a change to the other", () => {
    expect(LEGAL_TEXT[TERMS_PATH]).toContain(`**Last updated:** ${longDate(TERMS_VERSION)}`);
    expect(LEGAL_TEXT[PRIVACY_PATH]).toContain(`**Last updated:** ${longDate(TERMS_VERSION)}`);
  });
});

describe("negative", () => {
  it("publishes no placeholder, draft note or note to the owner", () => {
    for (const text of Object.values(LEGAL_TEXT)) {
      expect(text).not.toMatch(/\[(date|your [a-z]+)\]|____|Notes for the owner|not legal advice|Draft/i);
    }
  });

  it("treats only the two exact paths as legal pages", () => {
    for (const path of ["/terms/", "/Terms", "/privacy.html", "/", "/termsx"]) expect(isLegalPath(path)).toBe(false);
  });
});

describe("edge cases", () => {
  it("names the security and support addresses in both documents, and only links our own pages or mail", () => {
    render(<LegalPage path={TERMS_PATH} />);
    for (const link of screen.getAllByRole("link")) expect(link.getAttribute("href")).toMatch(/^(\/[a-z]|mailto:|https:\/\/)/);
    for (const text of Object.values(LEGAL_TEXT)) {
      expect(text).toContain("support@decklepad.com");
      expect(text).toContain("security@decklepad.com");
    }
  });
});

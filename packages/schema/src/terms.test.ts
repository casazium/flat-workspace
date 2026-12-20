import { describe, expect, it } from "vitest";
import { TERMS_VERSION, isTermsVersion } from "./terms.ts";

/** The version of the beta terms everyone accepts (decision 0107). */

describe("positive", () => {
  it("is a real day, which is the terms' last-updated date", () => {
    expect(isTermsVersion(TERMS_VERSION)).toBe(true);
    expect(TERMS_VERSION).toMatch(/^2\d{3}-\d{2}-\d{2}$/);
  });

  it("accepts any real day", () => {
    for (const day of ["2026-12-20", "2027-01-01", "2028-02-29"]) expect(isTermsVersion(day)).toBe(true);
  });
});

describe("negative", () => {
  it("refuses what isn't a day", () => {
    for (const value of ["", "2026-12", "20261220", "2026-12-20T00:00:00Z", "latest", "2026-1-2", undefined, null, 20261220, ["2026-12-20"]]) expect(isTermsVersion(value)).toBe(false);
  });
});

describe("edge cases", () => {
  it("refuses days that don't exist, and whitespace around a real one", () => {
    for (const value of ["2026-02-30", "2027-02-29", "2026-13-01", "2026-00-10", "2026-12-32", " 2026-12-20", "2026-12-20\n"]) expect(isTermsVersion(value)).toBe(false);
  });
});

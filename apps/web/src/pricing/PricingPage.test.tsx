// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { mount } from "../main.tsx";
import { initialFields, PricingPage } from "./PricingPage.tsx";

afterEach(cleanup);

const amount = (id: string) => screen.getByTestId(id).textContent;
const type = (name: string, value: string) => fireEvent.change(document.querySelector(`input[name="${name}"]`)!, { target: { value } });
const rangeLines = () => within(screen.getByTestId("ranges")).getAllByRole("listitem").map((li) => li.textContent);

describe("the pricing page", () => {
  describe("positive", () => {
    it("shows the demo team from a link: 25 members at $20 pay $500, Team is $99, saving $401", () => {
      render(<PricingPage search="?members=25&seat=20" />);
      expect([amount("current"), amount("ours"), amount("saving")]).toEqual(["$500", "$99", "$401"]);
      expect(screen.getByRole("heading", { name: "Team plan" })).toBeTruthy();
      expect(screen.getByText("a month, $6,000 a year")).toBeTruthy();
    });

    it("updates as the team's figures change, counting paid guests in today's cost", () => {
      render(<PricingPage search="?members=25&seat=20" />);
      type("members", "15");
      type("guests", "60");
      type("seat", "12");
      expect([amount("current"), amount("ours"), amount("saving")]).toEqual(["$900", "$99", "$801"]);
    });

    it("lists each paid plan with the seats it's cheaper from, matching the proposal at $10 a seat", () => {
      render(<PricingPage search="?members=25&seat=10" />);
      const rows = ["starter", "team", "business"].map((id) => document.querySelector(`tr[data-plan="${id}"] td:last-child`)!.textContent);
      expect(rows).toEqual(["4 paid seats", "10 paid seats", "25 paid seats"]);
    });

    it("draws both costs and marks the team on the chart", () => {
      render(<PricingPage search="?members=30&seat=10" />);
      // Width 640 less margins 64 and 16 over 119 steps; height 260 less margins 16 and 36. The top of the scale is the
      // larger cost at 120 members: $1,200 per seat against $249.
      const perSeat = document.querySelector('path[data-series="per-seat"]')!.getAttribute("d")!.split(" ");
      expect(perSeat[0]).toBe(`M64.0,${(16 + (1 - 1_000 / 120_000) * 208).toFixed(1)}`);
      expect(perSeat[119]).toBe("L624.0,16.0");
      const flat = document.querySelector('path[data-series="flat"]')!.getAttribute("d")!;
      // $0 to 3 members, $39 from 4, $99 from 11, $249 from 101: one rise at each, nowhere else.
      expect(flat.startsWith("M64.0,224.0")).toBe(true);
      const levels = [...new Set(flat.match(/V[\d.]+/g)!.map((v) => v.slice(1)))];
      expect(levels).toEqual([0, 3_900, 9_900, 24_900].map((cents) => (16 + (1 - cents / 120_000) * 208).toFixed(1)));
      expect(document.querySelector('line[data-marker="team"]')).not.toBeNull();
      // Each line is named, not only by its color.
      expect([...document.querySelectorAll(".chart-key span")].map((e) => e.textContent)).toEqual(["Per seat, as today", "One flat price"]);
      expect(screen.getByRole("img").getAttribute("aria-label")).toBe("Monthly cost from 1 to 120 members: per seat against flat");
    });

    it("routes /pricing to the calculator, and mounts into #root", async () => {
      render(<App path="/pricing" search="?members=3&seat=5" />);
      expect(amount("ours")).toBe("$0");
      cleanup();
      document.body.innerHTML = '<div id="root"></div>';
      const root = mount(document, { pathname: "/pricing", search: "?members=4&seat=5", hash: "" } as Location);
      // React renders a root when it next gets the chance, which on a busy machine can be later than one timer; and the
      // root is unmounted whatever happens, so a failure here leaves nothing behind for the next test.
      try {
        await waitFor(() => expect(document.querySelector('[data-testid="ours"]')?.textContent).toBe("$39"));
      } finally {
        act(() => root.unmount());
        document.body.innerHTML = "";
      }
    });
  });

  describe("negative", () => {
    it("explains each input it can't use, and shows no result", () => {
      render(<PricingPage search="?members=0&guests=x&seat=-3" />);
      const alerts = screen.getAllByRole("alert").map((a) => a.textContent).filter((t) => t !== "");
      expect(alerts).toHaveLength(3);
      expect(alerts[0]).toMatch(/Members must be a whole number from 1 to 500/);
      expect(screen.queryByTestId("current")).toBeNull();
      expect(document.querySelector('input[name="members"]')!.getAttribute("aria-invalid")).toBe("true");
    });

    it("says when flat pricing costs more, instead of showing a negative saving", () => {
      render(<PricingPage search="?members=5&seat=5" />);
      expect(screen.getByRole("heading", { name: "You'd pay more" })).toBeTruthy();
      expect(amount("saving")).toBe("$14");
    });

    it("shows a page-not-found link for any other path", () => {
      render(<App path="/check" search="" />);
      expect(screen.getByRole("link", { name: "see the pricing calculator" }).getAttribute("href")).toBe("/pricing");
    });

  });

  describe("edge cases", () => {
    it("lists every range where flat pricing is cheaper, the same or dearer", () => {
      render(<PricingPage search="?members=10&seat=5" />);
      expect(rangeLines()).toEqual([
        "1 to 3 members: flat pricing is cheaper",
        "4 to 7 members: flat pricing is dearer",
        "8 to 10 members: flat pricing is cheaper",
        "11 to 19 members: flat pricing is dearer",
        "20 to 500 members: flat pricing is cheaper",
      ]);
    });

    it("says it once when flat pricing is cheaper at every size", () => {
      render(<PricingPage search="?members=10&seat=25" />);
      expect(rangeLines()).toEqual(["Flat pricing is cheaper at every size up to 500 members."]);
    });

    it("lists ranges past the chart: at $2 a seat flat pricing is cheaper again from 125 members", () => {
      render(<PricingPage search="?members=25&seat=2" />);
      expect(rangeLines()).toEqual([
        "1 to 3 members: flat pricing is cheaper",
        "4 to 49 members: flat pricing is dearer",
        "50 to 100 members: flat pricing is cheaper",
        "101 to 124 members: flat pricing is dearer",
        "125 to 500 members: flat pricing is cheaper",
      ]);
      expect(screen.getByRole("img").getAttribute("aria-label")).toContain("1 to 120 members");
    });

    it("calls a tie the same price, not a saving", () => {
      render(<PricingPage search="?members=11&seat=9" />);
      expect(screen.getByRole("heading", { name: "The same price" })).toBeTruthy();
      expect(amount("saving")).toBe("$0");
    });

    it("handles a free seat price, single-member ranges and the defaults", () => {
      render(<PricingPage search="?members=12&seat=9" />);
      expect(rangeLines()).toContain("11 members: flat pricing is the same");
      cleanup();
      render(<PricingPage search="?members=2&seat=0" />);
      expect(document.querySelector('tr[data-plan="team"] td:last-child')!.textContent).toBe("never, at no cost per seat");
      expect(initialFields("")).toEqual({ members: "25", guests: "0", seat: "12" });
    });
  });
});

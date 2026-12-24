// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { compare, dollars } from "../pricing/calculator.ts";
import { MAX_PEOPLE, perPerson, PriceSlider, verdict } from "./PriceSlider.tsx";

afterEach(cleanup);
const people = () => screen.getByRole("slider", { name: "People on your team" });
const seat = () => screen.getByRole("textbox", { name: /What you pay per person/ });
const setPeople = (n: number) => fireEvent.change(people(), { target: { value: String(n) } });
const setSeat = (text: string) => fireEvent.change(seat(), { target: { value: text } });
const text = (id: string) => screen.getByTestId(id).textContent;
const lit = () => document.querySelectorAll(".dot.on").length;

describe("positive", () => {
  it("starts with 25 people at $12, and says what they'd keep", () => {
    render(<PriceSlider />);
    expect(text("price")).toBe("$99");
    expect(text("plan")).toBe("a month on Team, for all 25 of you");
    expect(screen.getByText("$3.96 a person here.")).toBeTruthy();
    expect(text("verdict")).toBe("You pay $300 a month now, so you'd keep $201.");
    expect(lit()).toBe(25);
  });

  it("follows the slider: the plan, its price, the dots and the sum", () => {
    render(<PriceSlider />);
    setPeople(8);
    expect([text("price"), text("plan"), text("verdict"), lit()]).toEqual(["$39", "a month on Starter, for all 8 of you", "You pay $96 a month now, so you'd keep $57.", 8]);
  });

  it("follows the price typed, leaving ours alone", () => {
    render(<PriceSlider />);
    setSeat("$9.90");
    expect([text("price"), text("verdict")]).toEqual(["$99", "You pay $247.50 a month now, so you'd keep $148.50."]);
  });
});

describe("positive, read aloud", () => {
  it("tells a screen reader the plan and its price as the slider moves, and the sum in a live region", () => {
    render(<PriceSlider />);
    setPeople(101);
    expect(people().getAttribute("aria-valuetext")).toBe("101 people: $249 a month on Business");
    setPeople(1);
    expect(people().getAttribute("aria-valuetext")).toBe("1 person: $0 a month on Free");
    const result = document.getElementById(seat().getAttribute("aria-describedby")!)!;
    expect(result.getAttribute("aria-live")).toBe("polite");
    expect(result.contains(screen.getByTestId("verdict"))).toBe(true);
  });

  it("names each control with the words shown beside it, so it can be asked for by voice", () => {
    render(<PriceSlider />);
    for (const control of [people(), seat()]) {
      const label = control.closest("label")!.cloneNode(true) as HTMLElement;
      label.querySelectorAll('[aria-hidden="true"]').forEach((e) => e.remove());
      expect(label.textContent!.trim().length).toBeGreaterThan(10);
      expect(control.getAttribute("aria-label")).toContain(label.textContent!.trim());
    }
  });
});

describe("negative", () => {
  it.each(["", "abc", "-5", "1.234", "1001", "1e3", "1,000"])("asks for a usable price instead of guessing from %j", (typed) => {
    render(<PriceSlider />);
    setSeat(typed);
    expect(text("verdict")).toBe("Enter a price from $0 to $1000, like 12 or 9.90.");
    expect(seat().getAttribute("aria-invalid")).toBe("true");
    // Ours needs no price from them.
    expect(text("price")).toBe("$99");
    setSeat("12");
    expect(seat().getAttribute("aria-invalid")).toBe("false");
    expect(text("verdict")).toContain("you'd keep $201");
  });

  it("says so when we'd cost more, rather than hiding it", () => {
    expect(verdict(11, "5")).toBe("You pay $55 a month now, so this would cost $44 more.");
    expect(verdict(25, "0")).toBe("You pay $0 a month now, so this would cost $99 more.");
  });
});

describe("edge cases", () => {
  it.each([
    [1, "$0", "Free", "just you"],
    [3, "$0", "Free", "all 3 of you"],
    [4, "$39", "Starter", "all 4 of you"],
    [10, "$39", "Starter", "all 10 of you"],
    [11, "$99", "Team", "all 11 of you"],
    [100, "$99", "Team", "all 100 of you"],
    [101, "$249", "Business", "all 101 of you"],
    [MAX_PEOPLE, "$249", "Business", `all ${MAX_PEOPLE} of you`],
  ])("at %i people is %s on %s, either side of each step", (n, price, plan, whom) => {
    render(<PriceSlider />);
    setPeople(n);
    expect([text("price"), text("plan"), lit()]).toEqual([price, `a month on ${plan}, for ${whom}`, n]);
  });

  it("runs from one person to the most, past which the price stops changing", () => {
    render(<PriceSlider />);
    expect([people().getAttribute("min"), people().getAttribute("max")]).toEqual(["1", String(MAX_PEOPLE)]);
    const ours = (members: number) => compare({ members, guests: 0, seatCents: 0 }).oursCents;
    expect(ours(500)).toBe(ours(MAX_PEOPLE));
    expect(document.querySelectorAll(".dot")).toHaveLength(MAX_PEOPLE);
  });

  it("agrees with the pricing calculator at every size", () => {
    for (let members = 1; members <= MAX_PEOPLE; members++) {
      const { currentCents, savingCents } = compare({ members, guests: 0, seatCents: 990 });
      expect(verdict(members, "9.90")).toContain(`You pay ${dollars(currentCents)} a month now`);
      expect(verdict(members, "9.90")).toContain(savingCents === 0 ? "the same" : dollars(Math.abs(savingCents)));
    }
  });

  it("says the same when the price is the same, and rounds one person's share to the cent", () => {
    expect(verdict(11, "9")).toBe("You pay $99 a month now, so it would cost the same.");
    expect([perPerson(9_900, 7), perPerson(24_900, 101), perPerson(0, 3), perPerson(9_900, 11)]).toEqual(["$14.14", "$2.47", "$0", "$9"]);
    for (const most of ["1000", "$1000", "1000.00"]) expect(verdict(25, most)).toContain("you'd keep $24,901");
  });
});

// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EnvironmentNotice } from "./EnvironmentNotice.tsx";
import { mount } from "./main.tsx";

/** The line that says which copy of the app this is (decision 0137). install/caddy.test.ts has how a deployment sets it. */
afterEach(cleanup);
const at = (pathname: string) => ({ pathname, search: "", hash: "" }) as Location;
/** The app as its page mounts it, at an address that needs no server. */
function open(pathname: string, environment?: string): { page: HTMLElement; close: () => void } {
  document.body.innerHTML = '<div id="root"></div>';
  let app!: ReturnType<typeof mount>;
  act(() => void (app = mount(document, at(pathname), history, () => { throw new Error("not needed here"); }, environment)));
  return { page: document.getElementById("root")!, close: () => act(() => app.unmount()) };
}

describe("positive", () => {
  it("is over the screen, whichever it is", () => {
    for (const [path, heading] of [["/pricing", /./], ["/terms", /terms/i], ["/nowhere", "Page not found"]] as const) {
      const { page, close } = open(path, "Staging: test data only");
      expect(page.firstElementChild).toBe(screen.getByRole("note"));
      expect(screen.getByRole("note").textContent).toBe("Staging: test data only");
      expect(screen.getAllByRole("heading", { name: heading }).length).toBeGreaterThan(0);
      close();
    }
  });
});

describe("negative", () => {
  it("is nothing at all where none is set, as in production", () => {
    for (const text of [undefined, "", "  \n\t"]) {
      const { container } = render(<EnvironmentNotice text={text} />);
      expect(container.innerHTML).toBe("");
      cleanup();
    }
    const { page, close } = open("/nowhere");
    expect(page.textContent).toContain("Page not found");
    expect(screen.queryByRole("note")).toBeNull();
    close();
  });

  it("shows markup as the text it is", () => {
    render(<EnvironmentNotice text={'<img src=x onerror="alert(1)"> & <b>test</b>'} />);
    expect(screen.getByRole("note").textContent).toBe('<img src=x onerror="alert(1)"> & <b>test</b>');
    expect(screen.getByRole("note").children).toHaveLength(0);
  });
});

describe("edge cases", () => {
  it("takes long and unusual text whole, without the spaces around it", () => {
    for (const text of ["x".repeat(2_000), "Prüfung 测试 🧪 اختبار", "a"]) {
      render(<EnvironmentNotice text={`  ${text}\n`} />);
      expect(screen.getByRole("note").textContent).toBe(text);
      cleanup();
    }
  });
});

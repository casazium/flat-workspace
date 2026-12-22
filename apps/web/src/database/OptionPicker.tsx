import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { MAX_OPTION_NAME } from "../rows/databases.ts";
import { Icon } from "../ui/Icon.tsx";
import { Popover, type Closing } from "../ui/Popover.tsx";
import { useNarrow } from "../workspace/narrow.ts";
import { matching, type Choice } from "./choices.ts";
import type { Tint } from "./tints.ts";

export type Pick = Choice & { readonly tint?: Tint | undefined };

type Props = {
  /** Names the list, as "Status of First". */
  label: string;
  /** Names the field, as "Edit Status". */
  field: string;
  choices: readonly Pick[];
  chosen: ReadonlySet<string>;
  /** Several can be chosen: it stays open. */
  several: boolean;
  /** There is a value to take away, offered as "No value". */
  clearable: boolean;
  /** What a person typed to open it, as the start of a search. */
  typed?: string | undefined;
  anchor: () => Element | null;
  /** A choice taken, or for several, taken away; null for no value. */
  onChoose: (id: string | null) => void;
  /** Makes a choice of this name; left out where none can be made. */
  onMake?: (name: string) => void;
  onClose: (how: Closing) => void;
};

type Line = { key: string; name: string; tint?: Tint | undefined; on: boolean; take: () => void; make?: boolean };

/**
 * A list to choose from beside a cell (decision 0130): a field to search in with the choices under it, as an ARIA
 * combobox. Arrows move, Enter takes, Escape closes.
 */
export function OptionPicker({ label, field, choices, chosen, several, clearable, typed, anchor, onChoose, onMake, onClose }: Props) {
  const [search, setSearch] = useState(typed ?? "");
  /** The line moved to by hand; until then, the one Enter would take. */
  const [moved, setMoved] = useState<string | null>(null);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // With a finger the list takes the keyboard: the field with it would raise the on-screen one over the choices.
  const narrow = useNarrow();
  const [finger] = useState(() => narrow || (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches));
  useEffect(() => {
    (finger && typed === undefined ? list.current : input.current)?.focus();
    // As it opens only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const name = search.trim();
  const { found, sure } = matching(choices, search);
  const after = () => {
    setSearch("");
    if (!several) onClose("done");
  };
  const lines: Line[] = [
    ...(clearable && name === "" ? [{ key: "none", name: "No value", on: false, take: () => (onChoose(null), after()) }] : []),
    ...found.map((c) => ({ key: `at ${c.id}`, name: c.name, tint: c.tint, on: chosen.has(c.id), take: () => (onChoose(c.id), after()) })),
    ...(onMake !== undefined && name !== "" && !choices.some((c) => c.name === name) ? [{ key: "make", name, make: true, on: false, take: () => (onMake(name), after()) }] : []),
  ];
  const by = (key: string | undefined) => lines.findIndex((l) => l.key === key);
  const usual = name === "" ? (several ? -1 : lines.findIndex((l) => l.on)) : sure || by("make") === -1 ? 0 : by("make");
  const at = moved !== null && by(moved) !== -1 ? by(moved) : usual;
  const active = lines[at];

  useEffect(() => {
    list.current?.querySelector(".active")?.scrollIntoView?.({ block: "nearest" });
  }, [active?.key]);

  const onKeyDown = (e: KeyboardEvent) => {
    // Enter that ends a word being composed (Japanese, Chinese) isn't a choice.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      return active === undefined ? onClose("done") : active.take();
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (lines.length === 0) return;
    const next = e.key === "ArrowDown" ? at + 1 : at === -1 ? lines.length - 1 : at - 1;
    setMoved(lines[(next + lines.length) % lines.length]!.key);
  };
  const controls = { "aria-activedescendant": active === undefined ? undefined : `${id} ${at}`.replaceAll(" ", "-"), onKeyDown };
  return (
    <Popover className="property-menu option-picker" label={label} anchor={anchor} onClose={onClose}>
      <input
        ref={input}
        role="combobox"
        aria-label={field}
        aria-expanded={true}
        aria-controls={id}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder={onMake === undefined ? "Find" : "Find or make one"}
        maxLength={MAX_OPTION_NAME}
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setMoved(null);
        }}
        {...controls}
      />
      <ul ref={list} id={id} role="listbox" aria-label={label} aria-multiselectable={several} tabIndex={finger ? 0 : -1} {...controls}>
        {lines.map((l, n) => (
          <li
            key={l.key}
            id={`${id} ${n}`.replaceAll(" ", "-")}
            role="option"
            aria-selected={l.on}
            className={n === at ? "active" : undefined}
            // The field keeps the keyboard.
            onMouseDown={(e) => e.preventDefault()}
            onClick={l.take}
          >
            <span className="mark" aria-hidden="true">
              {l.on ? <Icon name="check" /> : l.make === true ? <Icon name="plus" /> : null}
            </span>
            {l.make === true ? <span className="words">Make “{l.name}”</span> : l.tint === undefined ? <span className={l.key === "none" ? "words hint" : "words"}>{l.name}</span> : <span className="chip" data-tint={l.tint}>{l.name}</span>}
          </li>
        ))}
      </ul>
      {lines.length === 0 ? <p className="hint">{name === "" ? (onMake === undefined ? "Nobody to choose." : "No options yet. Type a name to make one.") : "Nothing matches."}</p> : null}
      {narrow || several ? (
        <div className="actions">
          <button type="button" className="primary" onClick={() => onClose("done")}>
            Done
          </button>
        </div>
      ) : null}
    </Popover>
  );
}

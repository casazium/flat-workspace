/**
 * The app's icons (decision 0126), drawn here rather than typed as symbols, which each system's fonts draw at their own
 * size and weight. They take the colour of the text beside them, and say nothing to a screen reader: what they mean is
 * in the words or the button's label.
 */
const DRAWN = {
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  plus: <path d="M8 3v10M3 8h10" />,
  menu: <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />,
  up: <path d="M8 13V3M4 7l4-4 4 4" />,
  down: <path d="M8 3v10M4 9l4 4 4-4" />,
  back: <path d="M13 8H3M7 4L3 8l4 4" />,
  table: <path d="M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM2.5 6h11M6.5 6v7.5" />,
  board: <path d="M3 2.5h2.5v11H3zM7 2.5h2.5v7H7zM11 2.5h2.5v9H11z" />,
  star: <path d="M8 2l1.8 3.7 4.1.6-3 2.9.7 4L8 11.3l-3.6 1.9.7-4-3-2.9 4.1-.6z" />,
  check: <path d="M3 8.5l3.2 3.2L13 5" />,
  chevron: <path d="M4.5 6.5L8 10l3.5-3.5" />,
  next: <path d="M6.5 4.5L10 8l-3.5 3.5" />,
  more: (
    <g fill="currentColor" stroke="none">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </g>
  ),
  search: <path d="M7 2.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9M10.3 10.3L13.5 13.5" />,
  inbox: <path d="M2.5 9L4 3h8l1.5 6v4h-11zM2.5 9H6l1 1.5h2L10 9h3.5" />,
  chat: <path d="M2.5 3h11v7.5H7.5L4.5 13v-2.5h-2z" />,
  page: <path d="M4 2.5h5L12 5.5v8H4zM9 2.5v3h3" />,
  pages: <path d="M5.5 2.5h7v9h-7zM5.5 4.5h-2v9h7v-2" />,
  settings: <path d="M2.5 5h6M11.5 5h2M10 3.5v3M2.5 11h2M7.5 11h6M6 9.5v3" />,
  trash: <path d="M3 4.5h10M6 4.5v-2h4v2M4.5 4.5l.5 9h6l.5-9" />,
  person: <path d="M8 2.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5M3 13.5a5 4.5 0 0 1 10 0" />,
  leave: <path d="M9.5 2.5h-6v11h6M6.5 8h7M11 5.5L13.5 8L11 10.5" />,
  clock: <path d="M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11M8 5v3.2l2 1.3" />,
  move: <path d="M2.5 8h11M10 4.5L13.5 8L10 11.5" />,
  download: <path d="M8 2.5v8M4.5 7L8 10.5L11.5 7M3 13.5h10" />,
  grip: (
    <g fill="currentColor" stroke="none">
      <circle cx="6" cy="3.5" r="1.2" />
      <circle cx="10" cy="3.5" r="1.2" />
      <circle cx="6" cy="8" r="1.2" />
      <circle cx="10" cy="8" r="1.2" />
      <circle cx="6" cy="12.5" r="1.2" />
      <circle cx="10" cy="12.5" r="1.2" />
    </g>
  ),
};
export type IconName = keyof typeof DRAWN;
export const ICONS = Object.keys(DRAWN) as IconName[];

export function Icon({ name, filled = false }: { name: IconName; filled?: boolean }) {
  return (
    <svg className="glyph" data-icon-name={name} viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      {DRAWN[name]}
    </svg>
  );
}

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

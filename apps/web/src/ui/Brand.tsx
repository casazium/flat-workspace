import { PRODUCT_MARK, PRODUCT_NAME } from "../install/names.ts";

/** Which product a page belongs to (decision 0126): the installed app's mark and its name, over signing in and joining. */
export function Brand() {
  return (
    <p className="brand">
      <svg className="glyph" viewBox="0 0 100 100" aria-hidden="true" focusable="false">
        <rect width="100" height="100" rx="20" fill="currentColor" />
        {PRODUCT_MARK.map((b) => (
          <rect key={`${b.x} ${b.y}`} className="mark" x={b.x * 100} y={b.y * 100} width={b.w * 100} height={b.h * 100} rx={b.r * 100} />
        ))}
      </svg>
      {PRODUCT_NAME}
    </p>
  );
}

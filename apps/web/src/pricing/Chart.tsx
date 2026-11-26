import { compare } from "./calculator.ts";

/**
 * Both monthly costs from 1 member to `upTo`, as a small hand-drawn SVG: today's per-seat cost rises with every seat,
 * ours steps at each plan's member limit. The team's size is marked.
 */
export type ChartProps = { members: number; guests: number; seatCents: number; upTo: number };

const WIDTH = 640;
const HEIGHT = 260;
const PAD = { left: 64, right: 16, top: 16, bottom: 36 };

export function Chart({ members, guests, seatCents, upTo }: ChartProps) {
  const sizes = Array.from({ length: upTo }, (_, i) => i + 1);
  const points = sizes.map((n) => compare({ members: n, guests, seatCents }));
  const top = Math.max(1, ...points.map((p) => Math.max(p.currentCents, p.oursCents)));
  const x = (n: number) => PAD.left + ((n - 1) / Math.max(1, upTo - 1)) * (WIDTH - PAD.left - PAD.right);
  const y = (cents: number) => PAD.top + (1 - cents / top) * (HEIGHT - PAD.top - PAD.bottom);
  const line = (pick: (i: number) => number) => sizes.map((n, i) => `${i === 0 ? "M" : "L"}${x(n).toFixed(1)},${y(pick(i)).toFixed(1)}`).join(" ");
  // Our cost is a step function: draw it with a step at each change, not a slope.
  const steps = sizes.map((n, i) => (i === 0 ? `M${x(n).toFixed(1)},` : `H${x(n).toFixed(1)} V`) + y(points[i]!.oursCents).toFixed(1)).join(" ");
  const ticks = [0, 0.5, 1].map((share) => Math.round(top * share));
  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={`Monthly cost from 1 to ${upTo} members: per seat against flat`} className="chart">
      {ticks.map((cents) => (
        <g key={cents}>
          <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(cents)} y2={y(cents)} className="grid" />
          <text x={PAD.left - 8} y={y(cents)} className="tick" textAnchor="end" dominantBaseline="middle">
            ${Math.round(cents / 100).toLocaleString("en-US")}
          </text>
        </g>
      ))}
      <text x={x(1)} y={HEIGHT - 12} className="tick">1</text>
      <text x={x(upTo)} y={HEIGHT - 12} className="tick" textAnchor="end">{upTo} members</text>
      <path d={line((i) => points[i]!.currentCents)} className="now" data-series="per-seat" />
      <path d={steps} className="ours" data-series="flat" />
      {members <= upTo && <line x1={x(members)} x2={x(members)} y1={PAD.top} y2={HEIGHT - PAD.bottom} className="team" data-marker="team" />}
    </svg>
  );
}

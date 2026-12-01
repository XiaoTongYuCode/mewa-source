import { useEffect, useId, useRef, useState } from "react";
import { number, shortNumber } from "./api";

export function TrendChart({
  points,
  label,
}: {
  points: { date: string; value: number }[];
  label: string;
}) {
  const id = useId().replaceAll(":", "");
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600),
    [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(entry.contentRect.width),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const height = 236,
    left = 52,
    right = 22,
    top = 22,
    bottom = 34;
  const max = Math.max(1, ...points.map((p) => p.value));
  const x = (i: number) =>
    left + (i * (width - left - right)) / Math.max(1, points.length - 1);
  const y = (v: number) =>
    height - bottom - (v / max) * (height - top - bottom);
  const line = points
    .map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`)
    .join(" ");
  const ticks = [
    ...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1]),
  ];
  const selected = active === null ? null : points[active];
  return (
    <>
      <div
        ref={ref}
        className="chart"
        tabIndex={0}
        role="group"
        aria-label={`${label}趋势。左右方向键查看数据，Escape 退出。`}
        onKeyDown={(e) => {
          if (
            !["ArrowLeft", "ArrowRight", "Home", "End", "Escape"].includes(
              e.key,
            )
          )
            return;
          e.preventDefault();
          setActive(
            e.key === "Escape"
              ? null
              : e.key === "Home"
                ? 0
                : e.key === "End"
                  ? points.length - 1
                  : Math.min(
                      points.length - 1,
                      Math.max(
                        0,
                        (active ?? 0) + (e.key === "ArrowRight" ? 1 : -1),
                      ),
                    ),
          );
        }}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setActive(
            Math.max(
              0,
              Math.min(
                points.length - 1,
                Math.round(
                  ((e.clientX - r.left - left) / (width - left - right)) *
                    (points.length - 1),
                ),
              ),
            ),
          );
        }}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
      >
        <svg
          style={{ height }}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`${label}，共 ${points.length} 天`}
        >
          <defs>
            <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="var(--accent)" stopOpacity=".18" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity=".01" />
            </linearGradient>
          </defs>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <g key={f}>
              <line
                className="chart-grid"
                x1={left}
                x2={width - right}
                y1={y(max * f)}
                y2={y(max * f)}
              />
              <text x={left - 12} y={y(max * f) + 4} textAnchor="end">
                {shortNumber(max * f)}
              </text>
            </g>
          ))}
          <path
            d={`${line} L${x(points.length - 1)},${height - bottom} L${left},${height - bottom}Z`}
            fill={`url(#${id})`}
          />
          <path
            d={line}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {ticks.map((i) => (
            <text
              key={i}
              x={x(i)}
              y={height - 8}
              textAnchor={
                i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"
              }
            >
              {points[i]?.date.slice(5).replace("-", "/")}
            </text>
          ))}
          {active !== null && selected && (
            <g>
              <line
                x1={x(active)}
                x2={x(active)}
                y1={top}
                y2={height - bottom}
                className="crosshair"
              />
              <circle
                cx={x(active)}
                cy={y(selected.value)}
                r="4"
                stroke="var(--surface)"
                strokeWidth="2"
                fill="var(--accent)"
              />
            </g>
          )}
        </svg>
        {selected && (
          <div
            className="chart-tooltip"
            role="status"
            style={{ left: Math.max(94, Math.min(width - 94, x(active!))) }}
          >
            <span>{selected.date}</span>
            <strong>
              {label}
              <b>{number(selected.value)}</b>
            </strong>
          </div>
        )}
      </div>
      <details className="chart-data">
        <summary>查看每日数据</summary>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>日期</th>
                <th>{label}</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.date}>
                  <td>{p.date}</td>
                  <td>{number(p.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

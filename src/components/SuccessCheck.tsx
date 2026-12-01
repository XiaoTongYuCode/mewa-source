import { useLayoutEffect, useRef } from "react";
import "./success-check.css";

/** Decorative confirmation; the surrounding success message provides its label. */
export function SuccessCheck({
  active = true,
  replayKey,
  className = "",
}: {
  active?: boolean;
  replayKey?: string | number;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = useRef(false);
  useLayoutEffect(() => {
    const check = ref.current!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    check.classList.remove("is-leaving");
    if (active) {
      check.hidden = false;
      const path = check.querySelector("path")!;
      check.style.setProperty(
        "--check-path-length",
        String(Math.ceil(path.getTotalLength()) + 1),
      );
      check.dataset.state = "out";
      void check.offsetWidth;
      check.dataset.state = "in";
      shown.current = true;
    } else if (shown.current) {
      check.classList.add("is-leaving");
      const raw = getComputedStyle(check).getPropertyValue("--check-exit-dur").trim();
      const parsed = Number.parseFloat(raw);
      const duration = Number.isFinite(parsed)
        ? parsed * (raw.endsWith("ms") ? 1 : raw.endsWith("s") ? 1000 : 1)
        : 500;
      timer = setTimeout(() => {
        check.dataset.state = "out";
        check.hidden = true;
        check.classList.remove("is-leaving");
        shown.current = false;
      }, duration + 20);
    } else {
      check.hidden = true;
    }
    return () => clearTimeout(timer);
  }, [active, replayKey]);

  return (
    <span
      ref={ref}
      className={`t-success-check success-check-badge ${className}`}
      data-state="out"
      aria-hidden="true"
    >
      <svg width="48" height="48" viewBox="0 0 48 48" fill="none">
        <path
          d="M17.2803 24.9602L21.7603 29.7602L30.7203 20.1602"
          stroke="white"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

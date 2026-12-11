import { useRef } from "react";

import { tr } from "../i18n";
/** A thin bar on a panel's edge: drag it to resize the panel, double-click for the normal width. */
export default function ResizeHandle({
  side,
  width,
  min,
  max,
  normal,
  onChange,
  label,
}: {
  side: "left" | "right";
  width: number;
  min: number;
  max: number;
  normal: number;
  onChange: (w: number) => void;
  label: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const clampW = (w: number) => Math.round(Math.min(Math.min(max, window.innerWidth * 0.6), Math.max(min, w)));
  return (
    <div
      className={`resize-handle is-${side}`}
      style={side === "left" ? { left: width - 3 } : { right: width - 3 }}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      tabIndex={0}
      title={tr("{label} (double-click for the normal width)", { label })}
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as Element).setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, w: width };
        document.body.classList.add("is-resizing");
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        const dx = e.clientX - start.current.x;
        onChange(clampW(start.current.w + (side === "left" ? dx : -dx)));
      }}
      onPointerUp={() => {
        start.current = null;
        document.body.classList.remove("is-resizing");
      }}
      onDoubleClick={() => onChange(normal)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        if (e.key === "ArrowLeft") onChange(clampW(width + (side === "left" ? -step : step)));
        else if (e.key === "ArrowRight") onChange(clampW(width + (side === "left" ? step : -step)));
      }}
    />
  );
}

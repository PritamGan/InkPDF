"use client";

/**
 * Full-spectrum HSV color picker: saturation/value square, hue slider and a
 * hex input. Every one of the 16.7M colors is reachable with a drag - no
 * preset-only limitation. Built touch-first (pointer capture, generous hit
 * areas) for tablet use.
 *
 * Contract with the parent:
 *  - `onChange(hex)`  fires continuously while dragging / typing. It should
 *    update the live tool color but NOT the recents list.
 *  - `onSelectRecent(hex)` fires when a recents chip is tapped and SHOULD
 *    push the color to the front of the recents list.
 *  - `onDone()` closes the picker; the parent then commits the final color
 *    to recents (see BottomToolbar).
 */
import { useRef, useState } from "react";
import { Check } from "lucide-react";
import {
  Hsv,
  clamp,
  hexToHsv,
  hsvToHex,
  normalizeHexInput,
} from "@/lib/pdf-studio/color";
import { cn } from "@/lib/utils";

interface ColorWheelPickerProps {
  /** Current tool color, "#rrggbb". */
  color: string;
  /** Last three colors used by this tool. */
  recents: string[];
  /** Live updates while dragging / typing (does NOT touch recents). */
  onChange: (hex: string) => void;
  /** A recents chip was tapped - selects the color including recents push. */
  onSelectRecent: (hex: string) => void;
  /** Close the picker. */
  onDone: () => void;
}

export function ColorWheelPicker({
  color,
  recents,
  onChange,
  onSelectRecent,
  onDone,
}: ColorWheelPickerProps) {
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(color));
  const [hexText, setHexText] = useState(color);
  /** Mirrors `hsv` so pointer handlers never read stale state. */
  const hsvRef = useRef<Hsv>(hexToHsv(color));
  /** Last hex this picker emitted - prevents redundant onChange calls. */
  const lastEmitted = useRef(color);
  const svDragging = useRef(false);
  const hueDragging = useRef(false);
  const svRef = useRef<HTMLDivElement | null>(null);
  const hueRef = useRef<HTMLDivElement | null>(null);

  /*
   * No prop-sync machinery is needed: the picker mounts fresh on every
   * open, so `color` at mount time is always current. While open, the only
   * external color entry point is a recents chip (the presets panel is
   * hidden behind the picker), handled in handleSelectRecent below.
   */

  const applyHsv = (next: Hsv) => {
    hsvRef.current = next;
    setHsv(next);
    const hex = hsvToHex(next);
    setHexText(hex);
    if (hex !== lastEmitted.current) {
      lastEmitted.current = hex;
      onChange(hex);
    }
  };

  /* ---------------------------------------------------------------- */
  /* Saturation / value square                                         */
  /* ---------------------------------------------------------------- */

  const svFromEvent = (e: React.PointerEvent) => {
    const el = svRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const s = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const v = 1 - clamp((e.clientY - rect.top) / rect.height, 0, 1);
    applyHsv({ ...hsvRef.current, s, v });
  };

  /* ---------------------------------------------------------------- */
  /* Hue slider                                                        */
  /* ---------------------------------------------------------------- */

  const hueFromEvent = (e: React.PointerEvent) => {
    const el = hueRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const h = clamp((e.clientX - rect.left) / rect.width, 0, 1) * 360;
    applyHsv({ ...hsvRef.current, h });
  };

  /* ---------------------------------------------------------------- */
  /* Hex input                                                         */
  /* ---------------------------------------------------------------- */

  const hexInvalid =
    hexText.trim() !== "" && normalizeHexInput(hexText) === null;

  const handleHexChange = (raw: string) => {
    setHexText(raw);
    const norm = normalizeHexInput(raw);
    if (norm) {
      const next = hexToHsv(norm);
      hsvRef.current = next;
      setHsv(next);
      if (norm !== lastEmitted.current) {
        lastEmitted.current = norm;
        onChange(norm);
      }
    }
  };

  /* ---------------------------------------------------------------- */
  /* Recents chip                                                       */
  /* ---------------------------------------------------------------- */

  const handleSelectRecent = (hex: string) => {
    const next = hexToHsv(hex);
    hsvRef.current = next;
    setHsv(next);
    setHexText(hex);
    lastEmitted.current = hex;
    onSelectRecent(hex);
  };

  /* ---------------------------------------------------------------- */

  return (
    <div
      data-testid="color-picker"
      className="ink-pop w-[min(92vw,340px)] rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-xl"
    >
      {/* header */}
      <div className="mb-3 flex items-center justify-between">
        <span className="text-xs font-bold uppercase tracking-wide text-zinc-500">
          Color picker
        </span>
        <button
          type="button"
          aria-label="Done"
          data-testid="picker-done"
          onClick={onDone}
          className="flex h-8 items-center gap-1 rounded-full bg-zinc-900 px-3 text-xs font-semibold text-white transition-colors hover:bg-zinc-700 active:bg-zinc-800"
        >
          <Check className="h-3.5 w-3.5" />
          Done
        </button>
      </div>

      {/* saturation / value square */}
      <div
        ref={svRef}
        data-testid="sv-square"
        aria-label="Saturation and brightness"
        className="relative mx-auto aspect-square w-full max-w-[208px] cursor-crosshair rounded-xl"
        style={{
          backgroundColor: `hsl(${hsv.h} 100% 50%)`,
          touchAction: "none",
        }}
        onPointerDown={(e) => {
          e.preventDefault();
          svDragging.current = true;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* pointer already gone */
          }
          svFromEvent(e);
        }}
        onPointerMove={(e) => {
          if (svDragging.current) svFromEvent(e);
        }}
        onPointerUp={() => {
          svDragging.current = false;
        }}
        onPointerCancel={() => {
          svDragging.current = false;
        }}
      >
        <div
          className="absolute inset-0 rounded-xl"
          style={{
            background: "linear-gradient(to right, #fff, rgba(255,255,255,0))",
          }}
        />
        <div
          className="absolute inset-0 rounded-xl"
          style={{
            background: "linear-gradient(to top, #000, rgba(0,0,0,0))",
          }}
        />
        <div
          data-testid="sv-handle"
          aria-hidden="true"
          className="pointer-events-none absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_1px_5px_rgba(0,0,0,0.45)] ring-1 ring-black/10"
          style={{
            left: `${hsv.s * 100}%`,
            top: `${(1 - hsv.v) * 100}%`,
            backgroundColor: color,
          }}
        />
      </div>

      {/* hue slider */}
      <div
        ref={hueRef}
        data-testid="hue-slider"
        aria-label="Hue"
        className="relative mt-3.5 flex h-7 cursor-ew-resize items-center"
        style={{ touchAction: "none" }}
        onPointerDown={(e) => {
          e.preventDefault();
          hueDragging.current = true;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* pointer already gone */
          }
          hueFromEvent(e);
        }}
        onPointerMove={(e) => {
          if (hueDragging.current) hueFromEvent(e);
        }}
        onPointerUp={() => {
          hueDragging.current = false;
        }}
        onPointerCancel={() => {
          hueDragging.current = false;
        }}
      >
        <div
          className="h-3.5 w-full rounded-full ring-1 ring-black/5"
          style={{
            background:
              "linear-gradient(to right, #ff0000, #ffff00 16.7%, #00ff00 33.3%, #00ffff 50%, #0000ff 66.7%, #ff00ff 83.3%, #ff0000)",
          }}
        />
        <div
          data-testid="hue-handle"
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_1px_5px_rgba(0,0,0,0.45)] ring-1 ring-black/10"
          style={{
            left: `${(hsv.h / 360) * 100}%`,
            backgroundColor: `hsl(${hsv.h} 100% 50%)`,
          }}
        />
      </div>

      {/* hex input */}
      <div className="mt-3 flex items-center gap-2">
        <div
          data-testid="hex-swatch"
          aria-hidden="true"
          className="h-9 w-9 shrink-0 rounded-lg ring-1 ring-black/10"
          style={{ backgroundColor: color }}
        />
        <input
          data-testid="hex-input"
          type="text"
          value={hexText}
          onChange={(e) => handleHexChange(e.target.value)}
          onBlur={() => setHexText(color)}
          onFocus={(e) => e.currentTarget.select()}
          placeholder="#fcba03"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          inputMode="text"
          aria-label="Hex color value"
          className={cn(
            "h-9 w-full rounded-lg border bg-white px-3 font-mono text-sm text-zinc-800 outline-none transition-colors placeholder:text-zinc-300",
            hexInvalid
              ? "border-red-400 focus:border-red-500"
              : "border-zinc-200 focus:border-zinc-500"
          )}
        />
      </div>

      {/* recents */}
      {recents.length > 0 && (
        <div className="mt-3 flex items-center gap-2">
          <span className="text-[10px] font-medium uppercase tracking-wide text-zinc-400">
            Recent
          </span>
          {recents.map((c, i) => (
            <button
              key={`${c}-${i}`}
              type="button"
              data-testid={`picker-recent-${i}`}
              aria-label={`Recent color ${c}`}
              onClick={() => handleSelectRecent(c)}
              className="h-6 w-6 rounded-full border border-zinc-300 transition-transform hover:scale-110 active:scale-95"
              style={{ backgroundColor: c }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

"use client";

/**
 * Floating bottom toolbar (pen / laser / highlighter / cover / hand) plus the
 * compact tool-settings panel that pops above it. Kept intentionally tiny so
 * the PDF keeps the majority of the screen. The rainbow-ring swatch opens the
 * full-spectrum ColorWheelPicker (SV square + hue slider + hex input).
 */
import { Slider } from "@/components/ui/slider";
import {
  Circle,
  Eraser,
  EyeOff,
  Hand,
  Highlighter,
  PenTool,
  Pipette,
  RectangleHorizontal,
  Shapes,
  Slash,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  COVER_PRESETS,
  COVER_WIDTH_MAX,
  COVER_WIDTH_MIN,
  EditToolId,
  ERASER_WIDTH_MAX,
  ERASER_WIDTH_MIN,
  HL_OPACITY_MAX,
  HL_OPACITY_MIN,
  HL_WIDTH_MAX,
  HL_WIDTH_MIN,
  HIGHLIGHTER_PRESETS,
  LASER_PRESETS,
  LASER_WIDTH_MAX,
  LASER_WIDTH_MIN,
  PEN_PRESETS,
  PEN_WIDTH_MAX,
  PEN_WIDTH_MIN,
  SettingsToolId,
  ShapeKind,
  SHAPE_PRESETS,
  SHAPE_WIDTH_MAX,
  SHAPE_WIDTH_MIN,
  ToolId,
} from "@/lib/pdf-studio/types";
import { usePdfStudio } from "@/lib/pdf-studio/store";
import { cn } from "@/lib/utils";
import { ColorWheelPicker } from "./ColorWheelPicker";

interface ToolUiConfig {
  label: string;
  icon: typeof PenTool;
  presets: string[];
  widthMin: number;
  widthMax: number;
  widthStep: number;
  hasOpacity: boolean;
  /** Laser strokes get a glowing thickness preview. */
  glow?: boolean;
  /** Cover tool: offer the auto page-background color chip. */
  isCover?: boolean;
  /** Eraser: size-only panel, no colors or opacity. */
  isEraser?: boolean;
}

const TOOL_UI: Record<SettingsToolId, ToolUiConfig> = {
  pen: {
    label: "Pen",
    icon: PenTool,
    presets: PEN_PRESETS,
    widthMin: PEN_WIDTH_MIN,
    widthMax: PEN_WIDTH_MAX,
    widthStep: 0.5,
    hasOpacity: false,
  },
  laser: {
    label: "Laser pen",
    icon: Zap,
    presets: LASER_PRESETS,
    widthMin: LASER_WIDTH_MIN,
    widthMax: LASER_WIDTH_MAX,
    widthStep: 0.5,
    hasOpacity: false,
    glow: true,
  },
  highlighter: {
    label: "Highlighter",
    icon: Highlighter,
    presets: HIGHLIGHTER_PRESETS,
    widthMin: HL_WIDTH_MIN,
    widthMax: HL_WIDTH_MAX,
    widthStep: 1,
    hasOpacity: true,
  },
  shape: {
    label: "Shapes",
    icon: Shapes,
    presets: SHAPE_PRESETS,
    widthMin: SHAPE_WIDTH_MIN,
    widthMax: SHAPE_WIDTH_MAX,
    widthStep: 1,
    hasOpacity: true,
  },
  cover: {
    label: "Cover",
    icon: EyeOff,
    presets: COVER_PRESETS,
    widthMin: COVER_WIDTH_MIN,
    widthMax: COVER_WIDTH_MAX,
    widthStep: 1,
    hasOpacity: true,
    isCover: true,
  },
  eraser: {
    label: "Eraser",
    icon: Eraser,
    presets: [],
    widthMin: ERASER_WIDTH_MIN,
    widthMax: ERASER_WIDTH_MAX,
    widthStep: 1,
    hasOpacity: false,
    isEraser: true,
  },
};

const TOOL_ORDER: SettingsToolId[] = ["pen", "laser", "highlighter", "shape", "cover", "eraser"];

const SHAPE_KINDS: { id: ShapeKind; label: string; icon: typeof Slash }[] = [
  { id: "line", label: "Line", icon: Slash },
  { id: "rect", label: "Rectangle", icon: RectangleHorizontal },
  { id: "oval", label: "Oval", icon: Circle },
];

function ShapeKindSelector({
  value,
  onChange,
}: {
  value: ShapeKind;
  onChange: (kind: ShapeKind) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Shape type"
      className="mb-3 grid grid-cols-3 gap-1 rounded-lg bg-zinc-100 p-1"
    >
      {SHAPE_KINDS.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          aria-pressed={value === id}
          data-testid={`shape-kind-${id}`}
          onClick={() => onChange(id)}
          className={cn(
            "flex h-8 items-center justify-center gap-1.5 rounded-md text-[11px] font-semibold transition-colors",
            value === id
              ? "bg-white text-zinc-900 shadow-sm"
              : "text-zinc-500 hover:text-zinc-800"
          )}
        >
          <Icon className="h-3.5 w-3.5" />
          {label}
        </button>
      ))}
    </div>
  );
}

function ColorSwatch({
  color,
  selected,
  onSelect,
  size = "md",
}: {
  color: string;
  selected: boolean;
  onSelect: (color: string) => void;
  size?: "md" | "sm";
}) {
  return (
    <button
      type="button"
      aria-label={`Color ${color}`}
      onClick={() => onSelect(color)}
      className={cn(
        "relative rounded-full border transition-transform",
        size === "md" ? "h-8 w-8" : "h-6 w-6",
        selected
          ? "border-zinc-900 ring-2 ring-zinc-900/70 ring-offset-2 ring-offset-white"
          : "border-zinc-300 hover:scale-110"
      )}
      style={{ backgroundColor: color }}
    />
  );
}

function RecentsRow({
  recents,
  onSelect,
  emptyHint,
}: {
  recents: string[];
  onSelect: (color: string) => void;
  emptyHint: string;
}) {
  return (
    <div className="flex items-center gap-1.5">
      {recents.length === 0 ? (
        <span className="text-[10px] leading-5 text-zinc-400">{emptyHint}</span>
      ) : (
        recents.map((c, i) => (
          <ColorSwatch key={`${c}-${i}`} color={c} selected={false} onSelect={onSelect} size="sm" />
        ))
      )}
    </div>
  );
}

/**
 * Rainbow-ring button - the gateway to the full color wheel picker.
 * The center dot shows the tool's current color.
 */
function ColorWheelButton({
  color,
  onOpen,
}: {
  color: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-label="Pick any color with the full color wheel"
      title="Any color"
      data-testid="open-color-wheel"
      onClick={onOpen}
      className="relative h-8 w-8 rounded-full border border-zinc-300 transition-transform hover:scale-110 active:scale-95"
      style={{
        background:
          "conic-gradient(from 0deg, #f87171, #fbbf24, #a3e635, #34d399, #22d3ee, #818cf8, #e879f9, #f87171)",
      }}
    >
      <span
        className="absolute inset-0 m-auto h-3.5 w-3.5 rounded-full border border-white/70"
        style={{ backgroundColor: color }}
      />
    </button>
  );
}

/** Cover-only chip: re-enables painting with the page's own background. */
function AutoBackgroundChip({
  active,
  onEnable,
}: {
  active: boolean;
  onEnable: () => void;
}) {
  return (
    <button
      type="button"
      aria-label="Auto-match the page background color"
      aria-pressed={active}
      data-testid="cover-auto-chip"
      onClick={onEnable}
      className={cn(
        "flex h-8 items-center gap-1.5 rounded-full border px-3 text-[11px] font-semibold transition-transform hover:scale-105 active:scale-95",
        active
          ? "border-zinc-900 bg-zinc-900 text-white"
          : "border-zinc-300 bg-white text-zinc-600"
      )}
    >
      <Pipette className="h-3.5 w-3.5" />
      Auto
    </button>
  );
}

function WidthPreview({
  color,
  width,
  opacity,
  max,
  glow,
  shape,
}: {
  color: string;
  width: number;
  opacity: number;
  max: number;
  glow?: boolean;
  shape?: ShapeKind;
}) {
  const h = Math.max(3, Math.min(26, (width / max) * 26 + 3));
  const strokeWidth = Math.max(1, Math.min(22, (width / max) * 22 + 1));
  return (
    <div
      className="flex h-10 w-full items-center justify-center overflow-hidden rounded-md bg-zinc-100"
      aria-hidden="true"
    >
      {shape ? (
        <svg viewBox="0 0 200 40" className="h-10 w-full">
          {shape === "line" && (
            <line
              x1="25"
              y1="20"
              x2="175"
              y2="20"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              opacity={opacity}
            />
          )}
          {shape === "rect" && (
            <rect
              x="35"
              y="6"
              width="130"
              height="28"
              rx="2"
              fill="none"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
              opacity={opacity}
            />
          )}
          {shape === "oval" && (
            <ellipse
              cx="100"
              cy="20"
              rx="72"
              ry="14"
              fill="none"
              stroke={color}
              strokeWidth={strokeWidth}
              opacity={opacity}
            />
          )}
        </svg>
      ) : (
        <div
          className="rounded-full"
          style={{
            width: "82%",
            height: `${h}px`,
            backgroundColor: color,
            opacity,
            boxShadow: glow ? `0 0 12px 3px ${color}` : undefined,
          }}
        />
      )}
    </div>
  );
}

function SliderRow({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-zinc-600">{label}</span>
        <span className="text-[11px] font-semibold tabular-nums text-zinc-800">{format(value)}</span>
      </div>
      <Slider
        value={[value]}
        min={min}
        max={max}
        step={step}
        onValueChange={(vals) => onChange(vals[0])}
        className="py-1"
      />
    </div>
  );
}

function ToolSettingsPanel({ onOpenPicker }: { onOpenPicker: () => void }) {
  const activeTool = usePdfStudio((s) => s.activeTool);
  const settings = usePdfStudio((s) =>
    s.activeTool === "hand" ? s.pen : s[activeTool]
  );
  const coverAuto = usePdfStudio((s) => s.coverAuto);
  const shapeKind = usePdfStudio((s) => s.shapeKind);
  const updateTool = usePdfStudio((s) => s.updateTool);
  const selectToolColor = usePdfStudio((s) => s.selectToolColor);
  const setShapeKind = usePdfStudio((s) => s.setShapeKind);
  const setCoverAuto = usePdfStudio((s) => s.setCoverAuto);

  if (activeTool === "hand") return null;
  const cfg = TOOL_UI[activeTool];

  return (
    <div
      data-testid="tool-settings"
      className="pointer-events-auto w-[min(92vw,360px)] rounded-2xl border border-zinc-200/90 bg-white/95 p-4 shadow-xl backdrop-blur-md"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-xs font-bold uppercase tracking-wide text-zinc-500">
          {cfg.label}
        </span>
        {!cfg.isEraser && (
          <RecentsRow
            recents={settings.recents}
            onSelect={(c) => selectToolColor(activeTool as EditToolId, c)}
            emptyHint="Recent colors appear here"
          />
        )}
      </div>

      {activeTool === "shape" && (
        <ShapeKindSelector value={shapeKind} onChange={setShapeKind} />
      )}

      {cfg.isEraser && (
        <p className="mb-3 text-[10px] leading-4 text-zinc-500">
          Drag over pen, laser and cover ink to cut away just the touched
          area. Touching a highlighter stroke or a shape removes it whole.
        </p>
      )}

      {!cfg.isEraser && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {cfg.isCover && (
            <AutoBackgroundChip
              active={coverAuto}
              onEnable={() => setCoverAuto(true)}
            />
          )}
          {cfg.presets.map((c) => (
            <ColorSwatch
              key={c}
              color={c}
              selected={!cfg.isCover || !coverAuto ? settings.color.toLowerCase() === c.toLowerCase() : false}
              onSelect={(c2) => selectToolColor(activeTool as EditToolId, c2)}
            />
          ))}
          <ColorWheelButton color={settings.color} onOpen={onOpenPicker} />
        </div>
      )}

      {cfg.isCover && coverAuto && (
        <p className="mb-3 text-[10px] leading-4 text-zinc-500">
          Auto paints with each page&apos;s own background color, so swiping
          over text simply hides it.
        </p>
      )}

      <div className="space-y-3">
        <SliderRow
          label={cfg.isEraser ? "Size" : "Thickness"}
          value={settings.width}
          min={cfg.widthMin}
          max={cfg.widthMax}
          step={cfg.widthStep}
          format={(v) => `${v} pt`}
          onChange={(v) => updateTool(activeTool, { width: v })}
        />
        {cfg.hasOpacity && (
          <SliderRow
            label="Opacity"
            value={settings.opacity}
            min={HL_OPACITY_MIN}
            max={HL_OPACITY_MAX}
            step={0.05}
            format={(v) => `${Math.round(v * 100)}%`}
            onChange={(v) => updateTool(activeTool, { opacity: v })}
          />
        )}
        <WidthPreview
          color={cfg.isEraser ? "#a1a1aa" : settings.color}
          width={settings.width}
          opacity={cfg.hasOpacity ? settings.opacity : 1}
          max={cfg.widthMax}
          glow={cfg.glow}
          shape={activeTool === "shape" ? shapeKind : undefined}
        />
      </div>
    </div>
  );
}

function ToolButton({
  tool,
  label,
  colorDot,
  active,
  onSelect,
  testid,
  children,
}: {
  tool: ToolId;
  label: string;
  colorDot?: string;
  active: boolean;
  onSelect: (t: ToolId) => void;
  testid: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      data-testid={testid}
      onClick={() => onSelect(tool)}
      className={cn(
        "relative flex h-11 w-12 flex-col items-center justify-center rounded-xl transition-colors",
        active ? "bg-zinc-900 text-white" : "text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-800"
      )}
    >
      {children}
      {colorDot && (
        <span
          className="absolute right-1.5 top-1.5 h-2.5 w-2.5 rounded-full border border-white/70 shadow"
          style={{ backgroundColor: colorDot }}
        />
      )}
    </button>
  );
}

export function BottomToolbar() {
  const activeTool = usePdfStudio((s) => s.activeTool);
  const settingsOpen = usePdfStudio((s) => s.settingsOpen);
  const setActiveTool = usePdfStudio((s) => s.setActiveTool);
  const setSettingsOpen = usePdfStudio((s) => s.setSettingsOpen);
  const pen = usePdfStudio((s) => s.pen);
  const laser = usePdfStudio((s) => s.laser);
  const highlighter = usePdfStudio((s) => s.highlighter);
  const shape = usePdfStudio((s) => s.shape);
  const cover = usePdfStudio((s) => s.cover);
  const eraser = usePdfStudio((s) => s.eraser);
  const coverAuto = usePdfStudio((s) => s.coverAuto);
  const updateTool = usePdfStudio((s) => s.updateTool);
  const selectToolColor = usePdfStudio((s) => s.selectToolColor);

  const [pickerOpen, setPickerOpen] = useState(false);
  /** Tool color when the wheel was opened - used to detect a real change. */
  const colorAtOpen = useRef<string | null>(null);
  /** Tool that was active when the wheel was opened. */
  const toolAtOpen = useRef<EditToolId | null>(null);

  const settingsByTool = { pen, laser, highlighter, shape, cover, eraser };
  const isSettingsTool = activeTool !== "hand";
  const canPickColor = activeTool !== "hand" && activeTool !== "eraser";
  const settings = isSettingsTool ? settingsByTool[activeTool] : pen;
  const showPicker = pickerOpen && canPickColor;

  const openPicker = () => {
    if (!canPickColor) return;
    colorAtOpen.current = settings.color;
    toolAtOpen.current = activeTool;
    setPickerOpen(true);
  };

  /**
   * Closing the wheel commits the final color: it was already applied live
   * via updateTool, so closing just records it in the tool's recents (once,
   * and only when it actually changed during the session).
   */
  const closePicker = () => {
    setPickerOpen(false);
    const start = colorAtOpen.current;
    const tool = toolAtOpen.current;
    colorAtOpen.current = null;
    toolAtOpen.current = null;
    if (!start || !tool) return;
    const state = usePdfStudio.getState();
    // Tool switched mid-pick: do not pollute the other tool's recents.
    if (state.activeTool !== tool) return;
    const current = state[tool].color;
    if (current.toLowerCase() !== start.toLowerCase()) {
      state.selectToolColor(tool, current);
    }
  };

  /**
   * Any explicit tool selection ends the wheel session (without committing,
   * matching the previous effect-driven behavior: switching tools mid-pick
   * keeps the live color but never touches the other tool's recents).
   */
  const handleToolSelect = (tool: ToolId) => {
    if (pickerOpen) {
      setPickerOpen(false);
      colorAtOpen.current = null;
      toolAtOpen.current = null;
    }
    setActiveTool(tool);
  };

  // Close the settings panel when switching away with the hand tool.
  useEffect(() => {
    if (activeTool === "hand") setSettingsOpen(false);
  }, [activeTool, setSettingsOpen]);

  return (
    <div className="pointer-events-none fixed inset-0 z-30 flex flex-col items-center justify-end gap-2 px-3 pb-3">
      {showPicker && (
        <div
          data-testid="picker-backdrop"
          className="absolute inset-0 -z-10 pointer-events-auto bg-zinc-900/10"
          onPointerDown={closePicker}
          aria-hidden="true"
        />
      )}

      {showPicker && (
        <div className="ink-pop pointer-events-auto">
          <ColorWheelPicker
            color={settings.color}
            recents={settings.recents}
            onChange={(hex) => updateTool(activeTool as EditToolId, { color: hex })}
            onSelectRecent={(hex) => selectToolColor(activeTool as EditToolId, hex)}
            onDone={closePicker}
          />
        </div>
      )}

      <div
        className={cn(
          "transition-all duration-200",
          settingsOpen && isSettingsTool && !showPicker
            ? "pointer-events-auto translate-y-0 opacity-100"
            : "pointer-events-none translate-y-3 opacity-0"
        )}
      >
        <ToolSettingsPanel onOpenPicker={openPicker} />
      </div>

      <div className="pointer-events-auto flex h-14 items-center gap-1 rounded-2xl border border-zinc-200/80 bg-white/90 px-2 shadow-xl backdrop-blur-md">
        {TOOL_ORDER.map((tool) => {
          const cfg = TOOL_UI[tool];
          const Icon = cfg.icon;
          const toolSettings = settingsByTool[tool];
          return (
            <ToolButton
              key={tool}
              tool={tool}
              label={`${cfg.label} - tap again for settings`}
              colorDot={
                tool === "eraser" || (tool === "cover" && coverAuto)
                  ? undefined
                  : toolSettings.color
              }
              active={activeTool === tool}
              onSelect={handleToolSelect}
              testid={`tool-${tool}`}
            >
              <Icon className="h-5 w-5" />
            </ToolButton>
          );
        })}
        <ToolButton
          tool="hand"
          label="Hand / scroll"
          active={activeTool === "hand"}
          onSelect={handleToolSelect}
          testid="tool-hand"
        >
          <Hand className="h-5 w-5" />
        </ToolButton>
      </div>
    </div>
  );
}

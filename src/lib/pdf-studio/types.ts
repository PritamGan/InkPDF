/** Shared types for the InkPDF annotator. */

/** Shape outline kinds drawn by the shapes tool. */
export type ShapeKind = "line" | "rect" | "oval";

/** Editing tools that leave ink on the page. */
export type EditToolId = "pen" | "laser" | "highlighter" | "shape" | "cover";

/** Tools that own a persisted settings panel (ink tools + the eraser). */
export type SettingsToolId = EditToolId | "eraser";

export type ToolId = SettingsToolId | "hand";

export const EDIT_TOOLS: EditToolId[] = ["pen", "laser", "highlighter", "shape", "cover"];

/** A single sample of a stroke, in page viewport units at scale 1 (== PDF points). */
export interface StrokePoint {
  x: number;
  y: number;
  /** Width of the stroke at this point, in viewport units (supports pressure). */
  w: number;
}

export interface Stroke {
  id: string;
  /** Original (0-based) pdf.js page index this stroke belongs to. */
  page: number;
  tool: EditToolId;
  /** Shape outline kind - only meaningful when tool === "shape". */
  shape?: ShapeKind;
  /** Hex color, e.g. "#fde047". */
  color: string;
  /** Base width in viewport units (PDF points). */
  width: number;
  /** 0..1, only meaningful for highlighter / shape / cover. */
  opacity: number;
  points: StrokePoint[];
}

export interface ToolSettings {
  color: string;
  width: number;
  opacity: number;
  recents: string[];
}

export type HistoryAction =
  | { type: "addStroke"; stroke: Stroke }
  | { type: "deletePage"; position: number; page: number }
  /**
   * One eraser gesture replaced a page's stroke list (freehand strokes can be
   * split into pieces; highlighter/shape strokes are removed whole). Storing
   * both snapshots makes the whole gesture a single undo/redo step.
   */
  | { type: "replaceStrokes"; page: number; before: Stroke[]; after: Stroke[] };

export const PEN_PRESETS = [
  "#111827", // ink black
  "#dc2626", // red
  "#16a34a", // green
  "#2563eb", // blue
  "#7c3aed", // violet
  "#92400e", // sepia
];

/** Vivid laser-pointer colors. */
export const LASER_PRESETS = [
  "#ff1f1f", // classic red laser
  "#39ff14", // neon green laser
  "#00e5ff", // cyan
  "#8b5cf6", // violet
  "#fbbf24", // amber
  "#f472b6", // pink
];

/** Common slide/notebook backgrounds for hiding content. */
export const COVER_PRESETS = [
  "#000000", // black
  "#111827", // near-black
  "#1e3a5f", // dark blue
  "#292524", // dark warm gray
  "#3b2a1a", // dark brown
  "#ffffff", // white
];

export const HIGHLIGHTER_PRESETS = [
  "#fde047", // yellow
  "#86efac", // green
  "#f9a8d4", // pink
  "#fdba74", // orange
  "#93c5fd", // sky
  "#d8b4fe", // lilac
];

/**
 * Shapes share the highlighter palette so the same six swatches appear in
 * both tool panels. Anything else is still reachable through the full color
 * wheel picker.
 */
export const SHAPE_PRESETS = HIGHLIGHTER_PRESETS;

export const PEN_WIDTH_MIN = 0.5;
/** Generous upper limit requested for writing large on slides. */
export const PEN_WIDTH_MAX = 48;
export const PEN_WIDTH_DEFAULT = 3;

export const LASER_WIDTH_MIN = 0.5;
/** Same range as the pen - "same options as normal pen". */
export const LASER_WIDTH_MAX = 48;
export const LASER_WIDTH_DEFAULT = 4;

export const HL_WIDTH_MIN = 4;
/** Very high upper limit for the highlighter, in PDF points (~70 mm). */
export const HL_WIDTH_MAX = 200;
export const HL_WIDTH_DEFAULT = 30;

export const SHAPE_WIDTH_MIN = 4;
/** Same generous ceiling as the highlighter - thick outlines on slides. */
export const SHAPE_WIDTH_MAX = 200;
export const SHAPE_WIDTH_DEFAULT = 8;

export const COVER_WIDTH_MIN = 4;
/** Big swipes hide whole paragraphs. */
export const COVER_WIDTH_MAX = 120;
export const COVER_WIDTH_DEFAULT = 40;

export const ERASER_WIDTH_MIN = 4;
export const ERASER_WIDTH_MAX = 120;
export const ERASER_WIDTH_DEFAULT = 24;

export const HL_OPACITY_MIN = 0.1;
export const HL_OPACITY_MAX = 1;
export const HL_OPACITY_DEFAULT = 0.4;

export const SHAPE_OPACITY_DEFAULT = 0.9;

export const COVER_OPACITY_DEFAULT = 1;

/**
 * The permanent laser look, painted as concentric round-cap passes:
 * a wide faint halo, a soft glow, the solid core and a white-hot center.
 * Shared by the live canvas renderer AND the PDF exporter so what you
 * see on screen is exactly what lands in the saved file.
 */
export interface LaserPass {
  /** Width multiplier applied to the stroke's base width. */
  mult: number;
  /** Pass opacity (0..1). */
  alpha: number;
  /** Mix this much white into the stroke color (0..1). */
  hot?: number;
}

export const LASER_PASSES: LaserPass[] = [
  { mult: 3.4, alpha: 0.15 },
  { mult: 1.9, alpha: 0.45 },
  { mult: 1.0, alpha: 1 },
  { mult: 0.45, alpha: 0.95, hot: 0.75 },
];

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 4;

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace("#", "");
  const full =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h;
  const n = parseInt(full, 16);
  return {
    r: ((n >> 16) & 255) / 255,
    g: ((n >> 8) & 255) / 255,
    b: (n & 255) / 255,
  };
}

export function uid(): string {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

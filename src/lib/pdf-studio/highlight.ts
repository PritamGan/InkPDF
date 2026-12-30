/**
 * Knockout rendering for the highlighter layer - the fix for translucent
 * strokes looking cloudy and too bright after commit.
 *
 * The highlighter must look IDENTICAL in three places: while the stylus is
 * down (live), after the stroke commits (canvas redraw) and inside the saved
 * PDF (export). The old renderer painted translucent strokes segment by
 * segment with globalAlpha, so every round-cap overlap compounded the alpha:
 * cloudy beads within one stroke and doubly-bright patches wherever strokes
 * crossed each other.
 *
 * The fix is a "last writer wins" knockout:
 *   1. ERASE the stroke's own footprint first (destination-out, alpha 1)
 *   2. PAINT the very same path at the stroke's opacity
 * Because the erase removes everything painted before beneath that path -
 * older highlighter strokes AND the previous frame's preview - every point
 * of the stroke ends up at exactly its own opacity. Overlapping strokes show
 * the newest one, uniformly, never brighter.
 *
 * All helpers stroke in the CONTEXT'S CURRENT TRANSFORM: the screen renderer
 * calls setTransform(ps, 0, 0, ps, 0, 0) and the exporter sets the
 * viewport->raster matrix, so identical code produces identical geometry in
 * both places. Stroke coordinates and widths are always page viewport units
 * (scale 1 == PDF points).
 */
import { EditToolId, Stroke, StrokePoint } from "./types";

/**
 * Opaque tools may vary width with stylus pressure. Marker-class tools
 * (highlighter, cover, laser) always render as ONE constant-width path so
 * their alpha stays uniform - a real marker does not get fatter when you
 * press harder either.
 */
export function toolUsesPressure(tool: EditToolId): boolean {
  return tool === "pen";
}

function eraseState(ctx: CanvasRenderingContext2D) {
  ctx.globalCompositeOperation = "destination-out";
  ctx.globalAlpha = 1;
  // Color channels are irrelevant for destination-out - only alpha is used.
  ctx.strokeStyle = "#000000";
  ctx.fillStyle = "#000000";
}

function paintState(ctx: CanvasRenderingContext2D, color: string, opacity: number) {
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = opacity;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
}

/**
 * Knockout-render one committed highlighter stroke. The caller sets the
 * ctx transform; the stroke is painted as a single round-capped polyline so
 * self-overlaps stay at uniform alpha. Legacy pressure-varying strokes fall
 * back to per-segment knockout (still no alpha compounding).
 */
export function knockoutStroke(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  if (stroke.tool === "shape") {
    knockoutShape(ctx, stroke);
    return;
  }

  const pts = stroke.points;
  if (!pts.length) return;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const uniform = pts.every((p) => Math.abs(p.w - pts[0].w) < 0.02);

  if (pts.length === 1) {
    const p = pts[0];
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(0.5, p.w / 2), 0, Math.PI * 2);
    eraseState(ctx);
    ctx.fill();
    paintState(ctx, stroke.color, stroke.opacity);
    ctx.fill();
  } else if (uniform) {
    ctx.lineWidth = Math.max(0.5, pts[0].w);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    eraseState(ctx);
    ctx.stroke();
    paintState(ctx, stroke.color, stroke.opacity);
    ctx.stroke();
  } else {
    // Legacy strokes captured with stylus pressure: erase+paint per segment.
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      ctx.lineWidth = Math.max(0.5, (a.w + b.w) / 2);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      eraseState(ctx);
      ctx.stroke();
      paintState(ctx, stroke.color, stroke.opacity);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * Knockout-render one committed shape outline. Shapes share the highlighter
 * layer so translucent ink NEVER compounds: the outline first erases its own
 * footprint (which also wipes any earlier highlighter it crosses) and then
 * repaints at its own opacity, exactly like a marker stroke. The same code
 * runs on screen and in the PDF exporter - both set the viewport transform
 * beforehand, so coordinates here are always viewport units (PDF points).
 */
function knockoutShape(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const pts = stroke.points;
  if (pts.length < 2) return;
  const a = pts[0];
  const b = pts[1];

  ctx.save();
  ctx.lineWidth = Math.max(0.5, stroke.width);
  ctx.lineCap = "round";
  // Every outline uses round joins: a thick marker border turns corners
  // with a natural rounded edge instead of poking out into sharp miter
  // spikes (most visible on rectangles).
  ctx.lineJoin = "round";

  // Build the path once and reuse it for both the erase and the paint pass.
  const trace = (): "fill" | "stroke" => {
    ctx.beginPath();
    if (stroke.shape === "rect") {
      ctx.rect(
        Math.min(a.x, b.x),
        Math.min(a.y, b.y),
        Math.abs(b.x - a.x),
        Math.abs(b.y - a.y)
      );
      return "stroke";
    }
    if (stroke.shape === "oval") {
      const w = Math.abs(b.x - a.x);
      const h = Math.abs(b.y - a.y);
      if (w < 0.5 || h < 0.5) {
        // Degenerate drag: a dot reads better than an invisible ellipse.
        ctx.arc(
          (a.x + b.x) / 2,
          (a.y + b.y) / 2,
          Math.max(0.5, ctx.lineWidth / 2),
          0,
          Math.PI * 2
        );
        return "fill";
      }
      ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      return "stroke";
    }
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    return "stroke";
  };

  const mode = trace();
  eraseState(ctx);
  if (mode === "fill") ctx.fill();
  else ctx.stroke();

  const paint = trace();
  paintState(ctx, stroke.color, stroke.opacity);
  if (paint === "fill") ctx.fill();
  else ctx.stroke();

  ctx.restore();
}

/** Live drawing: knockout the tap dot drawn on pointerdown. */
export function knockoutDot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  color: string,
  opacity: number
): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0.5, w / 2), 0, Math.PI * 2);
  eraseState(ctx);
  ctx.fill();
  paintState(ctx, color, opacity);
  ctx.fill();
  ctx.restore();
}

/**
 * Live drawing: knockout one newly appended segment. The erase removes the
 * previous segment's round-cap overlap before this segment repaints, so
 * joints stay at exactly the stroke's opacity while drawing.
 */
export function knockoutSegment(
  ctx: CanvasRenderingContext2D,
  a: StrokePoint,
  b: StrokePoint,
  color: string,
  opacity: number
): void {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(0.5, (a.w + b.w) / 2);
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  eraseState(ctx);
  ctx.stroke();
  paintState(ctx, color, opacity);
  ctx.stroke();
  ctx.restore();
}

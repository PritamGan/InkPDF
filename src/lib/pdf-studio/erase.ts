/**
 * Eraser geometry.
 *
 * Two erase behaviours, chosen per stroke type:
 *
 *  - Pen / laser / cover (freehand ink): AREA erasing. Only the part of the
 *    stroke touched by the eraser disappears; the rest of the stroke survives
 *    and is split into one or more independent pieces. Cutting happens on
 *    the stroke centreline at the point where the eraser (expanded by the
 *    stroke's own half-width) reaches it, so the visible gap equals the
 *    eraser's footprint even on very thick strokes.
 *
 *  - Highlighter / shape (marker ink): WHOLE-STROKE erasing. As soon as the
 *    eraser touches the rendered footprint (stroke width and round caps/joins
 *    included) the entire line/outline is deleted. Shapes are tested with
 *    their real geometry: line segments, the four edges of a rectangle and a
 *    128-segment approximation of an oval - never just the bounding box.
 *
 * All helpers work in page viewport units (scale 1 == PDF points), the same
 * coordinate space as Stroke.points, so results are independent of zoom.
 * Only strokes passed in are touched; callers pass one page's list.
 */
import { EDIT_TOOLS, EditToolId, LASER_PASSES, Stroke, StrokePoint, uid } from "./types";

export interface Pt {
  x: number;
  y: number;
}

/** Widest laser glow pass: the visible laser footprint is wider than its core. */
const LASER_MAX_MULT = Math.max(...LASER_PASSES.map((p) => p.mult));
/** How many line segments approximate an oval when hit-testing. */
const OVAL_HIT_SEGMENTS = 128;
/** Below this length a kept fragment is treated as a degenerate point. */
const MIN_PIECE_LENGTH = 1e-4;

export interface EraseResult {
  /** Resulting stroke list (identical reference when nothing was erased). */
  strokes: Stroke[];
  changed: boolean;
}

/** Highlighter + shapes are removed whole; everything else is area-erased. */
export function isWholeStroke(stroke: Stroke): boolean {
  return stroke.tool === "highlighter" || stroke.tool === "shape";
}

function isEditTool(tool: unknown): tool is EditToolId {
  return typeof tool === "string" && (EDIT_TOOLS as readonly string[]).includes(tool);
}

/* ------------------------------------------------------------------ */
/* 2D helpers (all squared distances avoid unnecessary sqrts)          */
/* ------------------------------------------------------------------ */

/** Squared distance from point P to segment AB (degenerate AB = point). */
function pointSegmentDist2(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 0) {
    t = ((px - ax) * dx + (py - ay) * dy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const qx = ax + t * dx;
  const qy = ay + t * dy;
  const ex = px - qx;
  const ey = py - qy;
  return ex * ex + ey * ey;
}

function cross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

/** True only for a proper crossing; touching/collinear is covered by point distances. */
function segmentsCross(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): boolean {
  const o1 = cross(ax, ay, bx, by, cx, cy);
  const o2 = cross(ax, ay, bx, by, dx, dy);
  const o3 = cross(cx, cy, dx, dy, ax, ay);
  const o4 = cross(cx, cy, dx, dy, bx, by);
  return (
    ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) &&
    ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))
  );
}

/** Squared minimum distance between segments AB and CD. */
function segmentSegmentDist2(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): number {
  if (segmentsCross(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointSegmentDist2(ax, ay, cx, cy, dx, dy),
    pointSegmentDist2(bx, by, cx, cy, dx, dy),
    pointSegmentDist2(cx, cy, ax, ay, bx, by),
    pointSegmentDist2(dx, dy, ax, ay, bx, by)
  );
}

/**
 * Visual half-width used by the area eraser. Laser strokes render a wide
 * glow around their core, so the glow width counts as the stroke's footprint;
 * pen and cover use their actual half width.
 */
function freehandHalfWidth(tool: EditToolId, w: number): number {
  return tool === "laser" ? (w * LASER_MAX_MULT) / 2 : w / 2;
}

/* ------------------------------------------------------------------ */
/* Bounding boxes (cached per immutable stroke object)                  */
/* ------------------------------------------------------------------ */

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const boxCache = new WeakMap<Stroke, Box>();

function strokeBox(stroke: Stroke): Box {
  const cached = boxCache.get(stroke);
  if (cached) return cached;

  const pts = stroke.points;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let half = 0;

  if (stroke.tool === "shape") {
    const pad = Math.max(0.5, stroke.width / 2);
    half = pad;
    const count = Math.min(2, pts.length);
    for (let i = 0; i < count; i++) {
      const p = pts[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  } else if (pts.length > 0) {
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
      const h = freehandHalfWidth(stroke.tool, p.w);
      if (h > half) half = h;
    }
    // Keep a little slack for the round caps at the ends.
    half += 0.5;
  }

  const box: Box = Number.isFinite(minX)
    ? { minX: minX - half, minY: minY - half, maxX: maxX + half, maxY: maxY + half }
    : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  boxCache.set(stroke, box);
  return box;
}

function boxesOverlap(a: Box, b: Box): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

/* ------------------------------------------------------------------ */
/* Whole-stroke hit test (highlighter + shapes)                         */
/* ------------------------------------------------------------------ */

function capsuleHitSegment(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  halfWidth: number,
  ex: number,
  ey: number,
  fx: number,
  fy: number,
  eraserRadius: number
): boolean {
  const reach = eraserRadius + halfWidth;
  return segmentSegmentDist2(ax, ay, bx, by, ex, ey, fx, fy) <= reach * reach;
}

function pointHitSegment(
  px: number,
  py: number,
  radius: number,
  ex: number,
  ey: number,
  fx: number,
  fy: number,
  eraserRadius: number
): boolean {
  const reach = eraserRadius + radius;
  return pointSegmentDist2(px, py, ex, ey, fx, fy) <= reach * reach;
}

/**
 * Whether eraser segment [e,f] touches the rendered footprint of a
 * highlighter stroke or a shape outline (line / rectangle border / oval).
 */
function wholeStrokeHit(stroke: Stroke, e: Pt, f: Pt, eraserRadius: number): boolean {
  const pts = stroke.points;

  if (stroke.tool === "highlighter") {
    if (pts.length === 0) return false;
    if (pts.length === 1) {
      const p = pts[0];
      return pointHitSegment(p.x, p.y, Math.max(0.5, p.w / 2), e.x, e.y, f.x, f.y, eraserRadius);
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const p = pts[i];
      const q = pts[i + 1];
      // Rendered width is constant for new strokes; legacy pressure strokes
      // use the per-segment average. Max() errs on the side of detecting.
      const w = Math.max(p.w, q.w);
      if (capsuleHitSegment(p.x, p.y, q.x, q.y, Math.max(0.5, w / 2), e.x, e.y, f.x, f.y, eraserRadius)) {
        return true;
      }
    }
    return false;
  }

  // Shapes (all share the outline stroke width from the stroke settings).
  if (!isEditTool(stroke.tool)) return false;
  const half = Math.max(0.5, stroke.width / 2);
  if (pts.length === 0) return false;
  if (pts.length < 2) {
    const p = pts[0];
    return pointHitSegment(p.x, p.y, half, e.x, e.y, f.x, f.y, eraserRadius);
  }
  const p = pts[0];
  const q = pts[1];

  if (stroke.shape === "rect") {
    const x1 = Math.min(p.x, q.x);
    const x2 = Math.max(p.x, q.x);
    const y1 = Math.min(p.y, q.y);
    const y2 = Math.max(p.y, q.y);
    const edges: [number, number, number, number][] = [
      [x1, y1, x2, y1],
      [x2, y1, x2, y2],
      [x2, y2, x1, y2],
      [x1, y2, x1, y1],
    ];
    for (const [ax, ay, bx, by] of edges) {
      if (capsuleHitSegment(ax, ay, bx, by, half, e.x, e.y, f.x, f.y, eraserRadius)) return true;
    }
    return false;
  }

  if (stroke.shape === "oval") {
    const cx = (p.x + q.x) / 2;
    const cy = (p.y + q.y) / 2;
    const rx = Math.abs(q.x - p.x) / 2;
    const ry = Math.abs(q.y - p.y) / 2;
    // Renderer turns a degenerate drag into a filled dot.
    if (rx * 2 < 0.5 || ry * 2 < 0.5) {
      return pointHitSegment(cx, cy, Math.max(0.5, stroke.width / 2), e.x, e.y, f.x, f.y, eraserRadius);
    }
    let prevX = cx + rx;
    let prevY = cy;
    for (let k = 1; k <= OVAL_HIT_SEGMENTS; k++) {
      const ang = (k / OVAL_HIT_SEGMENTS) * Math.PI * 2;
      const x = cx + rx * Math.cos(ang);
      const y = cy + ry * Math.sin(ang);
      if (capsuleHitSegment(prevX, prevY, x, y, half, e.x, e.y, f.x, f.y, eraserRadius)) {
        return true;
      }
      prevX = x;
      prevY = y;
    }
    return false;
  }

  // Line (also the default for unknown shape kinds).
  return capsuleHitSegment(p.x, p.y, q.x, q.y, half, e.x, e.y, f.x, f.y, eraserRadius);
}

/* ------------------------------------------------------------------ */
/* Area erasing for freehand strokes (pen / laser / cover)              */
/* ------------------------------------------------------------------ */

/**
 * Computes the interval of t in [0, 1] where the point on stroke segment
 * p0->p1 is covered by the eraser capsule around segment a->b, or null when
 * the eraser does not reach this segment.
 *
 * Distance from a moving point on a line segment to a fixed convex set (the
 * eraser segment) is a convex function of t. Subtracting the linearly
 * interpolated stroke half-width keeps it convex, so the erased set is a
 * single interval that ternary search + binary refinement can locate
 * reliably - no coarse sampling artifacts or missed crossings.
 */
function erasedInterval(
  p0: StrokePoint,
  p1: StrokePoint,
  tool: EditToolId,
  a: Pt,
  b: Pt,
  eraserRadius: number
): [number, number] | null {
  const h0 = freehandHalfWidth(tool, p0.w);
  const h1 = freehandHalfWidth(tool, p1.w);
  const maxH = Math.max(h0, h1);

  // Cheap exact rejection: min centreline distance exceeds the widest reach.
  const minD2 = segmentSegmentDist2(p0.x, p0.y, p1.x, p1.y, a.x, a.y, b.x, b.y);
  const maxReach = eraserRadius + maxH + 1e-7;
  if (minD2 > maxReach * maxReach) return null;

  const f = (t: number): number => {
    const x = p0.x + (p1.x - p0.x) * t;
    const y = p0.y + (p1.y - p0.y) * t;
    const h = h0 + (h1 - h0) * t;
    const d2 = pointSegmentDist2(x, y, a.x, a.y, b.x, b.y);
    return Math.sqrt(d2) - (eraserRadius + h);
  };

  // Ternary search for the minimum of the convex function on [0, 1].
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 28; i++) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    if (f(m1) <= f(m2)) hi = m2;
    else lo = m1;
  }
  const tMin = (lo + hi) / 2;
  if (f(tMin) > 0) return null;

  let left: number;
  if (f(0) <= 0) {
    left = 0;
  } else {
    let l = 0;
    let r = tMin;
    for (let i = 0; i < 24; i++) {
      const m = (l + r) / 2;
      if (f(m) <= 0) r = m;
      else l = m;
    }
    left = (l + r) / 2;
  }

  let right: number;
  if (f(1) <= 0) {
    right = 1;
  } else {
    let l = tMin;
    let r = 1;
    for (let i = 0; i < 24; i++) {
      const m = (l + r) / 2;
      if (f(m) <= 0) l = m;
      else r = m;
    }
    right = (l + r) / 2;
  }

  if (right - left < 1e-6) return null;
  return [left, right];
}

function lerpPoint(p0: StrokePoint, p1: StrokePoint, t: number): StrokePoint {
  return {
    x: p0.x + (p1.x - p0.x) * t,
    y: p0.y + (p1.y - p0.y) * t,
    w: p0.w + (p1.w - p0.w) * t,
  };
}

function samePoint(a: StrokePoint, b: StrokePoint): boolean {
  return Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9 && Math.abs(a.w - b.w) < 1e-9;
}

function pieceLength(points: StrokePoint[]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return len;
}

/**
 * Applies one eraser capsule to a freehand stroke.
 * Returns null when the stroke is untouched, otherwise the list of remaining
 * pieces (empty when the whole stroke was erased).
 */
function eraseFreehandStroke(
  stroke: Stroke,
  a: Pt,
  b: Pt,
  eraserRadius: number
): Stroke[] | null {
  const pts = stroke.points;
  if (pts.length === 0) return null;

  if (pts.length === 1) {
    const p = pts[0];
    const h = freehandHalfWidth(stroke.tool, p.w);
    const reach = eraserRadius + h;
    const d2 = pointSegmentDist2(p.x, p.y, a.x, a.y, b.x, b.y);
    return d2 <= reach * reach ? [] : null;
  }

  const runs: StrokePoint[][] = [];
  let open: StrokePoint[] | null = null;
  let anyErased = false;

  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const hit = erasedInterval(p0, p1, stroke.tool, a, b, eraserRadius);

    if (!hit) {
      // Whole segment survives.
      if (!open) open = [p0];
      if (!samePoint(open[open.length - 1], p1)) open.push(p1);
      continue;
    }

    anyErased = true;
    const [lo, hi] = hit;

    if (lo > 1e-6) {
      // The start of the segment survives up to the cut.
      if (!open) open = [p0];
      const cut = lerpPoint(p0, p1, lo);
      if (!samePoint(open[open.length - 1], cut)) open.push(cut);
      runs.push(open);
      open = null;
    } else if (open) {
      // Erased from the segment start: the run ends at p0.
      runs.push(open);
      open = null;
    }

    if (hi < 1 - 1e-6) {
      // The end of the segment survives after the cut.
      const start = lerpPoint(p0, p1, hi);
      open = [start];
      if (!samePoint(start, p1)) open.push(p1);
    } else {
      open = null;
    }
  }
  if (open) runs.push(open);

  if (!anyErased) return null;

  const pieces: Stroke[] = [];
  for (const run of runs) {
    if (run.length < 2 || pieceLength(run) < MIN_PIECE_LENGTH) continue;
    pieces.push({
      ...stroke,
      id: uid(),
      points: run,
    });
  }
  return pieces;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Erases along a single eraser segment (or a single point when a == b) from
 * one page's stroke list. Returns the same array reference when nothing
 * changed, so callers can skip canvas/store updates cheaply.
 */
export function eraseWithSegment(
  strokes: Stroke[],
  a: Pt,
  b: Pt,
  eraserRadius: number
): EraseResult {
  if (strokes.length === 0) return { strokes, changed: false };

  const eraserBox: Box = {
    minX: Math.min(a.x, b.x) - eraserRadius,
    minY: Math.min(a.y, b.y) - eraserRadius,
    maxX: Math.max(a.x, b.x) + eraserRadius,
    maxY: Math.max(a.y, b.y) + eraserRadius,
  };

  let out: Stroke[] | null = null;

  for (let i = 0; i < strokes.length; i++) {
    const stroke = strokes[i];
    if (!boxesOverlap(strokeBox(stroke), eraserBox)) {
      if (out) out.push(stroke);
      continue;
    }

    if (isWholeStroke(stroke)) {
      if (wholeStrokeHit(stroke, a, b, eraserRadius)) {
        if (!out) out = strokes.slice(0, i);
        // The entire highlighter/shape is removed.
      } else if (out) {
        out.push(stroke);
      }
      continue;
    }

    const pieces = eraseFreehandStroke(stroke, a, b, eraserRadius);
    if (pieces === null) {
      if (out) out.push(stroke);
    } else {
      if (!out) out = strokes.slice(0, i);
      for (const piece of pieces) out.push(piece);
    }
  }

  if (!out) return { strokes, changed: false };
  return { strokes: out, changed: true };
}

/** Convenience helper: erase along an entire polyline path in one call. */
export function eraseWithPath(strokes: Stroke[], path: Pt[], eraserRadius: number): EraseResult {
  if (path.length === 0) return { strokes, changed: false };
  let current = strokes;
  let changed = false;
  if (path.length === 1) {
    const res = eraseWithSegment(current, path[0], path[0], eraserRadius);
    return { strokes: res.strokes, changed: res.changed };
  }
  for (let i = 0; i < path.length - 1; i++) {
    const res = eraseWithSegment(current, path[i], path[i + 1], eraserRadius);
    if (res.changed) {
      current = res.strokes;
      changed = true;
    }
  }
  return { strokes: current, changed };
}

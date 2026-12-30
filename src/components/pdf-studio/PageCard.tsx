"use client";

/**
 * PageCard renders one PDF page plus its ink layers and owns all
 * pointer/stylus/gesture handling for that page.
 *
 * Layer stack (bottom -> top), all inside an isolated stacking context:
 *   1. base canvas    - the rendered PDF page
 *   2. pen canvas     - committed pen / laser / cover strokes (opaque)
 *   3. ink canvas     - highlighter + shape strokes, live AND committed
 *                        (knockout compositing: each stroke erases its own
 *                        footprint before repainting, so overlaps never
 *                        compound alpha). Blend mode is multiply on light
 *                        pages, screen on dark pages so the marker glows
 *                        instead of vanishing. It sits ABOVE the pen canvas
 *                        so a highlighter/shape drawn over a covered area
 *                        paints on top of the opaque cover instead of being
 *                        hidden beneath it.
 *   4. scratch canvas - live strokes for laser / cover (full-redraw preview)
 *
 * Input model:
 *   - stylus / mouse  -> always draws (pen strokes follow stylus pressure)
 *   - touch, stylus mode off  -> single finger draws, two fingers pan/pinch
 *   - touch, stylus mode on   -> fingers pan/pinch only (palm rejection)
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PageBackground, sampleCanvasBackground, setPageBackground } from "@/lib/pdf-studio/background";
import { lightenHex } from "@/lib/pdf-studio/color";
import { eraseWithSegment, Pt } from "@/lib/pdf-studio/erase";
import {
  knockoutDot,
  knockoutSegment,
  knockoutStroke,
  toolUsesPressure,
} from "@/lib/pdf-studio/highlight";
import { usePdfStudio } from "@/lib/pdf-studio/store";
import {
  EditToolId,
  LASER_PASSES,
  ShapeKind,
  Stroke,
  StrokePoint,
  ToolId,
  uid,
} from "@/lib/pdf-studio/types";

interface PageCardProps {
  origIdx: number;
  displayNo: number;
  visible: boolean;
  dims: { w: number; h: number } | undefined;
  width: number;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  zoomAt: (midX: number, midY: number, zoom: number) => void;
  /** Hand a release velocity to the viewer's momentum engine. */
  requestFling: (vx: number, vy: number, pathDist: number) => void;
  /** Halt the viewer's momentum scroll (any new pointer contact). */
  stopFling: () => void;
}

interface DrawingState {
  pointerId: number;
  pointerType: string;
  tool: EditToolId;
  color: string;
  width: number;
  opacity: number;
  points: StrokePoint[];
  /** Shape tool only: which outline is being dragged. */
  shape?: ShapeKind;
  /** laser / cover / shape redraw the whole live stroke every move (soft-layer
   * + uniform-alpha joins); the highlighter draws knockouts straight onto the
   * ink layer; pen draws segment-wise on the pen layer. */
  liveRedraw: boolean;
}

interface GestureState {
  touchIds: number[];
  startDist: number;
  startZoom: number;
}

interface EraserState {
  pointerId: number;
  pointerType: string;
  /** Eraser radius in viewport units (PDF points). */
  radius: number;
  /** Last eraser point already queued. */
  last: Pt;
  /** Segments collected since the last flush (batched per animation frame). */
  pending: { a: Pt; b: Pt }[];
  /** Current page stroke list after the live erases applied so far. */
  working: Stroke[];
  /** Snapshot of the page list when the gesture began (for undo). */
  before: Stroke[];
  changed: boolean;
  raf: number | null;
}

/**
 * Applies all queued eraser segments to the gesture's working stroke list.
 * Returns true when the list changed. Only that page's strokes are passed in,
 * so erasing can never touch another page's annotations.
 */
function processEraserPending(er: EraserState): boolean {
  if (er.pending.length === 0) return false;
  let working = er.working;
  let changed = false;
  for (const seg of er.pending) {
    const res = eraseWithSegment(working, seg.a, seg.b, er.radius);
    if (res.changed) {
      working = res.strokes;
      changed = true;
    }
  }
  er.pending = [];
  if (changed) {
    er.working = working;
    er.changed = true;
  }
  return changed;
}

const PAN_TOOL = "hand";

/* Pan physics: long fast swipes should fly through pages.
 * While the finger is down a sustained fast drag engages "turbo" (the
 * scroll outruns the finger); on release the remaining velocity is handed
 * to the viewer's momentum engine for a long glide. */
const PAN_TURBO_ENGAGE = 1.6; // px/ms sustained drag speed that engages turbo
const PAN_TURBO_RELEASE = 0.7; // px/ms below which turbo drops back out
const PAN_TURBO_GAIN = 2.2; // scroll amplification while turbo is engaged
const PAN_VEL_WINDOW = 110; // ms of pointer history used for velocity

/** Widest laser glow pass - used to size the scratch clear rectangle. */
const LASER_MAX_MULT = Math.max(...LASER_PASSES.map((p) => p.mult));

export function PageCard({
  origIdx,
  displayNo,
  visible,
  dims,
  width,
  scrollRef,
  zoomAt,
  requestFling,
  stopFling,
}: PageCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const inkRef = useRef<HTMLCanvasElement | null>(null);
  const scratchRef = useRef<HTMLCanvasElement | null>(null);
  const penRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  /** viewport (scale 1) width/height and canvas px per viewport unit. */
  const metaRef = useRef<{ w: number; h: number; ps: number } | null>(null);

  const pointersRef = useRef(new Map<number, { type: string; x: number; y: number }>());
  const drawingRef = useRef<DrawingState | null>(null);
  const eraserRef = useRef<EraserState | null>(null);
  const gestureRef = useRef<GestureState | null>(null);
  const panRef = useRef<{ pointerId: number; x: number; y: number; path: number } | null>(null);
  /** Recent pointer samples for the release-velocity calculation. */
  const panHistoryRef = useRef<{ x: number; y: number; t: number }[]>([]);
  const panTurboRef = useRef(false);
  /** Page background sample (dark flag + dominant color) for this page. */
  const bgRef = useRef<PageBackground | null>(null);
  /** Wrapper rect cached for the duration of a stroke: getBoundingClientRect
   * on every pointer event forces layout and shows up as stylus latency. */
  const wrapRectRef = useRef<DOMRect | null>(null);
  /** Pending animation frame used to coalesce live laser/cover/shape redraws. */
  const liveRafRef = useRef<number | null>(null);
  /** Device-pixel bounds of the live scratch content, so a moving preview
   * clears only its own (small) footprint instead of the whole canvas. */
  const scratchBBoxRef = useRef<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  const [renderW, setRenderW] = useState(0);
  const pdfDoc = usePdfStudio((s) => s.pdfDoc);

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  const redrawInkLayers = useCallback(() => {
    const meta = metaRef.current;
    const ink = inkRef.current;
    const pen = penRef.current;
    const scratch = scratchRef.current;
    if (!meta || !ink || !pen) return;
    const ictx = ink.getContext("2d");
    const pctx = pen.getContext("2d");
    const sctx = scratch?.getContext("2d");
    if (!ictx || !pctx) return;

    ictx.setTransform(1, 0, 0, 1, 0, 0);
    ictx.clearRect(0, 0, ink.width, ink.height);
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.clearRect(0, 0, pen.width, pen.height);
    // The scratch layer only ever holds the *live* stroke; once the store
    // updated, its committed twin exists on the ink/pen layer and the live
    // raster has to go (this is also the commit path for laser/cover).
    if (sctx && scratch) {
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.clearRect(0, 0, scratch.width, scratch.height);
    }

    const strokes = usePdfStudio.getState().strokesByPage[origIdx] ?? [];
    // Highlighter AND shape strokes live on the knockout ink layer, in stroke
    // order: every stroke first erases its own footprint, so overlapping ink
    // (including a highlighter crossing a shape outline) shows the newest
    // stroke at one uniform opacity instead of stacking into a darker patch.
    const knockoutStrokes: Stroke[] = [];
    for (const stroke of strokes) {
      if (stroke.tool === "highlighter" || stroke.tool === "shape") {
        knockoutStrokes.push(stroke);
      } else {
        drawStroke(pctx, stroke, meta.ps);
      }
    }
    if (knockoutStrokes.length > 0) {
      ictx.save();
      ictx.setTransform(meta.ps, 0, 0, meta.ps, 0, 0);
      for (const stroke of knockoutStrokes) knockoutStroke(ictx, stroke);
      ictx.restore();
    }
  }, [origIdx]);

  // Render the PDF page whenever visibility, width or document changes.
  useEffect(() => {
    if (!visible || !pdfDoc || renderW < 40) return;
    let cancelled = false;
    let task: { cancel: () => void } | null = null;

    (async () => {
      try {
        const page = await pdfDoc.getPage(origIdx + 1);
        if (cancelled) return;
        const vp1 = page.getViewport({ scale: 1 });

        // dpr cap 2: the PDF page itself stays perfectly crisp on tablets
        // (their dpr is 2), while canvas GPU memory is halved vs dpr 3 -
        // four full-resolution layers per page is what pushes Android
        // renderers over the edge during rotation.
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        let ps = (renderW * dpr) / vp1.width;
        ps = Math.min(ps, 4);
        const MAX_PIXELS = 3600;
        if (vp1.width * ps > MAX_PIXELS) ps = MAX_PIXELS / vp1.width;
        if (vp1.height * ps > MAX_PIXELS) ps = MAX_PIXELS / vp1.height;

        const cw = Math.max(1, Math.round(vp1.width * ps));
        const ch = Math.max(1, Math.round(vp1.height * ps));
        for (const c of [baseRef.current, inkRef.current, scratchRef.current, penRef.current]) {
          if (!c) continue;
          if (c.width !== cw) c.width = cw;
          if (c.height !== ch) c.height = ch;
        }
        metaRef.current = { w: vp1.width, h: vp1.height, ps: cw / vp1.width };

        const bctx = baseRef.current?.getContext("2d");
        if (!bctx) return;
        bctx.setTransform(1, 0, 0, 1, 0, 0);
        bctx.clearRect(0, 0, cw, ch);

        const vp = page.getViewport({ scale: ps });
        const renderTask = page.render({ canvasContext: bctx, viewport: vp });
        task = renderTask;
        await renderTask.promise;
        if (cancelled) return;

        // Sample the rendered pixels: drives the highlighter blend mode
        // (screen on dark slides) and the cover tool's auto color.
        const base = baseRef.current;
        if (base) {
          const bg = sampleCanvasBackground(base);
          if (bg) {
            bgRef.current = bg;
            setPageBackground(origIdx, bg);
            if (inkRef.current) {
              inkRef.current.style.mixBlendMode = bg.dark ? "screen" : "multiply";
            }
          }
        }
        redrawInkLayers();
      } catch (err) {
        if (!cancelled) console.warn(`[inkpdf] page ${origIdx + 1} render failed`, err);
      }
    })();

    return () => {
      cancelled = true;
      try {
        task?.cancel();
      } catch {
        /* already finished */
      }
    };
  }, [visible, pdfDoc, origIdx, renderW, redrawInkLayers]);

  // Release canvas memory when scrolled far away.
  useEffect(() => {
    if (visible) return;
    for (const c of [baseRef.current, inkRef.current, scratchRef.current, penRef.current]) {
      if (c) {
        c.width = 0;
        c.height = 0;
      }
    }
    metaRef.current = null;
  }, [visible]);

  // Track card width (zoom / window resize) and re-render, debounced.
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => setRenderW(Math.round(el.clientWidth)), 140);
    });
    ro.observe(el);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  // Keep this page's ink canvases in sync with the store.
  useEffect(() => {
    const unsub = usePdfStudio.subscribe((state, prev) => {
      const nextList = state.strokesByPage[origIdx];
      const prevList = prev.strokesByPage[origIdx];
      if (nextList === prevList) return;

      // Fast path: one stroke appended (the normal commit). Draw just that
      // stroke instead of clearing and re-rendering the whole page - on a
      // heavily annotated document the full redraw after every stroke is a
      // visible hitch. Undo/redo/page edits still take the full path.
      const meta = metaRef.current;
      const ink = inkRef.current;
      const pen = penRef.current;
      const a = prevList ?? [];
      const b = nextList ?? [];
      if (
        meta &&
        ink &&
        pen &&
        b.length === a.length + 1 &&
        a.every((s, i) => s === b[i])
      ) {
        const stroke = b[b.length - 1];
        if (stroke.tool === "highlighter" || stroke.tool === "shape") {
          const ictx = ink.getContext("2d");
          if (ictx) {
            ictx.save();
            ictx.setTransform(meta.ps, 0, 0, meta.ps, 0, 0);
            knockoutStroke(ictx, stroke);
            ictx.restore();
          }
        } else {
          const pctx = pen.getContext("2d");
          if (pctx) drawStroke(pctx, stroke, meta.ps);
        }
        return;
      }

      redrawInkLayers();
    });
    return unsub;
  }, [origIdx, redrawInkLayers]);

  /* ------------------------------------------------------------------ */
  /* Ink drawing helpers                                                 */
  /* ------------------------------------------------------------------ */

  const toViewportUnits = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = wrapRef.current;
    const meta = metaRef.current;
    if (!el || !meta) return null;
    // Use the rect cached at pointer-down; falling back to a fresh layout
    // read only when one is not available.
    const rect = wrapRectRef.current ?? el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * meta.w,
      y: ((clientY - rect.top) / rect.height) * meta.h,
    };
  };

  /** Wipe the live-preview canvas completely (start / end of a stroke). */
  const clearScratchAll = useCallback(() => {
    const scratch = scratchRef.current;
    if (!scratch) return;
    const sctx = scratch.getContext("2d");
    if (!sctx) return;
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.clearRect(0, 0, scratch.width, scratch.height);
    scratchBBoxRef.current = null;
  }, []);

  /** Full redraw of the live laser/cover/shape stroke on the scratch layer.
   * Rebuilding the whole path each move keeps every soft layer and every
   * segment join at uniform alpha - no blotches where round caps overlap.
   * Only the stroke's own footprint is cleared: wiping the whole multi-MP
   * canvas every pointer move was the main source of stylus latency. */
  const redrawLiveStroke = useCallback(() => {
    const d = drawingRef.current;
    const meta = metaRef.current;
    const scratch = scratchRef.current;
    if (!d || !meta || !scratch) return;
    const sctx = scratch.getContext("2d");
    if (!sctx) return;
    sctx.setTransform(1, 0, 0, 1, 0, 0);

    // Laser glow is widest; every other preview is padded by the half stroke
    // width (round caps/joins never extend beyond that).
    const passMult = d.tool === "laser" ? LASER_MAX_MULT : 1;
    const pad = ((d.width * passMult) / 2) * meta.ps + 2;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of d.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) return;

    const prev = scratchBBoxRef.current;
    const curX0 = minX * meta.ps - pad;
    const curY0 = minY * meta.ps - pad;
    const curX1 = maxX * meta.ps + pad;
    const curY1 = maxY * meta.ps + pad;
    const x0 = Math.max(0, Math.floor(prev ? Math.min(prev.x0, curX0) : curX0));
    const y0 = Math.max(0, Math.floor(prev ? Math.min(prev.y0, curY0) : curY0));
    const x1 = Math.min(scratch.width, Math.ceil(prev ? Math.max(prev.x1, curX1) : curX1));
    const y1 = Math.min(scratch.height, Math.ceil(prev ? Math.max(prev.y1, curY1) : curY1));
    if (x1 > x0 && y1 > y0) sctx.clearRect(x0, y0, x1 - x0, y1 - y0);
    scratchBBoxRef.current = { x0, y0, x1, y1 };

    drawStroke(
      sctx,
      {
        id: "live",
        page: origIdx,
        tool: d.tool,
        ...(d.shape ? { shape: d.shape } : {}),
        color: d.color,
        width: d.width,
        opacity: d.opacity,
        points: d.points,
      },
      meta.ps
    );
  }, [origIdx]);

  /** Coalesce several pointer moves into one redraw per animation frame. */
  const scheduleLiveRedraw = useCallback(() => {
    if (liveRafRef.current != null) return;
    liveRafRef.current = requestAnimationFrame(() => {
      liveRafRef.current = null;
      redrawLiveStroke();
    });
  }, [redrawLiveStroke]);

  const cancelLiveRedraw = useCallback(() => {
    if (liveRafRef.current != null) {
      cancelAnimationFrame(liveRafRef.current);
      liveRafRef.current = null;
    }
  }, []);

  /* ------------------------------------------------------------------ */
  /* Eraser                                                              */
  /* ------------------------------------------------------------------ */

  const beginErase = (e: React.PointerEvent) => {
    const state = usePdfStudio.getState();
    const pos = toViewportUnits(e.clientX, e.clientY);
    if (!pos) return;
    const radius = Math.max(1, state.eraser.width / 2);
    const before = state.strokesByPage[origIdx] ?? [];
    // A tap is a zero-length segment: erase whatever is under the pointer.
    const first = eraseWithSegment(before, pos, pos, radius);
    eraserRef.current = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      radius,
      last: pos,
      pending: [],
      working: first.strokes,
      before,
      changed: first.changed,
      raf: null,
    };
    if (first.changed) state.applyEraseLive(origIdx, first.strokes);
  };

  const extendErase = (e: React.PointerEvent) => {
    const er = eraserRef.current;
    if (!er) return;

    const native = e.nativeEvent as PointerEvent & {
      getCoalescedEvents?: () => PointerEvent[];
    };
    let events: PointerEvent[];
    try {
      const coalesced = native.getCoalescedEvents?.() ?? [];
      events = coalesced.length > 0 ? coalesced : [native];
    } catch {
      events = [native];
    }

    for (const ev of events) {
      const pos = toViewportUnits(ev.clientX, ev.clientY);
      if (!pos) continue;
      if (Math.hypot(pos.x - er.last.x, pos.y - er.last.y) < 0.15) continue;
      er.pending.push({ a: er.last, b: pos });
      er.last = pos;
    }

    if (er.pending.length > 0 && er.raf == null) {
      er.raf = requestAnimationFrame(() => {
        const cur = eraserRef.current;
        if (!cur || cur !== er) return;
        cur.raf = null;
        if (processEraserPending(cur)) {
          usePdfStudio.getState().applyEraseLive(origIdx, cur.working);
        }
      });
    }
  };

  /** Ends an eraser gesture, committing ONE undo/redo history entry. */
  const finalizeErase = useCallback(() => {
    const er = eraserRef.current;
    if (!er) return;
    eraserRef.current = null;
    if (er.raf != null) {
      cancelAnimationFrame(er.raf);
      er.raf = null;
    }
    processEraserPending(er);
    wrapRectRef.current = null;
    if (er.changed) {
      // Sets the final stroke list and pushes one replaceStrokes action.
      usePdfStudio.getState().commitErase(origIdx, er.before, er.working);
    }
  }, [origIdx]);

  const beginDrawing = (e: React.PointerEvent) => {
    const state = usePdfStudio.getState();
    const tool = state.activeTool;
    // Hand pans and the eraser has its own begin/erase/finalize path.
    if (tool === "hand" || tool === "eraser") return;
    if (!metaRef.current) return;

    const settings = state[tool];
    const pos = toViewportUnits(e.clientX, e.clientY);
    if (!pos) return;

    let color = settings.color;
    // Cover auto mode: paint with this page's dominant background color so
    // swiped-over content simply disappears into the slide.
    if (tool === "cover" && state.coverAuto && bgRef.current) {
      color = bgRef.current.color;
    }

    // Marker-class tools (highlighter / cover / laser) keep a constant width
    // so they always render as one uniform-alpha path; only the pen follows
    // stylus pressure.
    const pressure =
      toolUsesPressure(tool) && e.pointerType === "pen" && e.pressure > 0
        ? e.pressure
        : null;
    const w = pressure != null ? settings.width * (0.3 + 1.4 * pressure) : settings.width;

    const liveRedraw = tool === "laser" || tool === "cover" || tool === "shape";
    drawingRef.current = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      tool,
      ...(tool === "shape" ? { shape: state.shapeKind } : {}),
      color,
      width: settings.width,
      opacity: settings.opacity,
      points: [{ x: pos.x, y: pos.y, w }],
      liveRedraw,
    };

    const meta = metaRef.current;
    const scratch = scratchRef.current;
    if (liveRedraw && scratch) {
      // Laser / cover / shape preview lives on the scratch layer. Cover gets
      // its alpha via CSS (uniform, no joins); shapes paint their own alpha.
      // Shapes are knockout-rendered on the ink layer when committed, so
      // preview them with the same page blend (multiply/screen) to avoid a
      // jarring color jump on release.
      scratch.style.mixBlendMode =
        tool === "shape" ? (bgRef.current?.dark ? "screen" : "multiply") : "normal";
      scratch.style.opacity = tool === "cover" ? String(settings.opacity) : "1";
      clearScratchAll();
      redrawLiveStroke();
    } else if (tool === "highlighter") {
      // The live highlighter draws straight onto the ink layer with knockout
      // compositing: each new segment erases its own footprint before
      // repainting, so the preview is pixel-for-pixel what the committed
      // stroke will look like (no cloudiness, no alpha stacking).
      const ictx = inkRef.current?.getContext("2d");
      if (ictx) {
        ictx.save();
        ictx.setTransform(meta.ps, 0, 0, meta.ps, 0, 0);
        knockoutDot(ictx, pos.x, pos.y, w, color, settings.opacity);
        ictx.restore();
      }
    } else {
      const pctx = penRef.current?.getContext("2d");
      if (pctx) drawDot(pctx, pos.x, pos.y, w, color, meta.ps);
    }
  };

  const extendDrawing = (e: React.PointerEvent) => {
    const d = drawingRef.current;
    const meta = metaRef.current;
    if (!d || !meta) return;

    // Shapes are defined by their two drag anchors: start and current point.
    if (d.tool === "shape") {
      const pos = toViewportUnits(e.clientX, e.clientY);
      if (!pos) return;
      const point: StrokePoint = { x: pos.x, y: pos.y, w: d.width };
      if (d.points.length < 2) d.points.push(point);
      else d.points[1] = point;
      scheduleLiveRedraw();
      return;
    }

    const native = e.nativeEvent as PointerEvent & {
      getCoalescedEvents?: () => PointerEvent[];
    };
    let events: PointerEvent[];
    try {
      const coalesced = native.getCoalescedEvents?.() ?? [];
      events = coalesced.length > 0 ? coalesced : [native];
    } catch {
      events = [native];
    }

    const minDist = d.tool === "highlighter" || d.tool === "cover" ? 1.1 : 0.7;
    const isHighlighter = d.tool === "highlighter";
    // Highlighter: knockout segments onto the ink layer (ctx transform is
    // viewport units). Pen: plain opaque segments on the pen layer.
    const ictx = isHighlighter ? inkRef.current?.getContext("2d") : null;
    const pctx = d.tool === "pen" ? penRef.current?.getContext("2d") : null;
    if (ictx) {
      ictx.save();
      ictx.setTransform(meta.ps, 0, 0, meta.ps, 0, 0);
    }

    for (const ev of events) {
      const pos = toViewportUnits(ev.clientX, ev.clientY);
      if (!pos) continue;
      const last = d.points[d.points.length - 1];
      const dx = pos.x - last.x;
      const dy = pos.y - last.y;
      if (Math.hypot(dx, dy) < minDist) continue;

      const pressure =
        toolUsesPressure(d.tool) && ev.pointerType === "pen" && ev.pressure > 0
          ? ev.pressure
          : null;
      const target =
        pressure != null ? d.width * (0.3 + 1.4 * pressure) : d.width;
      const w = last.w + (target - last.w) * 0.4; // smooth pressure transitions
      const point: StrokePoint = { x: pos.x, y: pos.y, w };
      d.points.push(point);
      if (ictx) knockoutSegment(ictx, last, point, d.color, d.opacity);
      else if (pctx) drawSegment(pctx, last, point, d.color, meta.ps);
    }
    if (ictx) ictx.restore();

    // Laser / cover: rebuild the whole live stroke once per animation frame
    // (coalesced) so a fast stylus cannot queue up dozens of full redraws.
    if (d.liveRedraw) scheduleLiveRedraw();
  };

  const finalizeDrawing = () => {
    const d = drawingRef.current;
    if (!d) return;
    drawingRef.current = null;
    cancelLiveRedraw();
    wrapRectRef.current = null;

    const scratch = scratchRef.current;
    // A tap with the shapes tool has no extent - drop it instead of saving a
    // zero-area outline.
    if (d.tool === "shape" && d.points.length < 2) {
      clearScratchAll();
      if (scratch) {
        scratch.style.opacity = "1";
        scratch.style.mixBlendMode = "normal";
      }
      return;
    }

    if (d.points.length === 1) {
      // A tap: duplicate the point with a tiny offset so export produces ink.
      const p = d.points[0];
      d.points.push({ x: p.x + 0.01, y: p.y, w: p.w });
    }

    const stroke: Stroke = {
      id: uid(),
      page: origIdx,
      tool: d.tool,
      ...(d.shape ? { shape: d.shape } : {}),
      color: d.color,
      width: d.width,
      opacity: d.opacity,
      points: d.points,
    };
    usePdfStudio.getState().addStroke(stroke);
    // The store subscription has already composited the committed stroke on
    // the ink/pen layer. Drop the live preview now.
    clearScratchAll();
    if (scratch) {
      scratch.style.opacity = "1";
      scratch.style.mixBlendMode = "normal";
    }
  };

  const cancelDrawing = () => {
    const d = drawingRef.current;
    if (!d) return;
    drawingRef.current = null;
    cancelLiveRedraw();
    wrapRectRef.current = null;
    clearScratchAll();
    const scratch = scratchRef.current;
    if (scratch) {
      scratch.style.opacity = "1";
      scratch.style.mixBlendMode = "normal";
    }
    redrawInkLayers(); // drops the partial pen stroke
  };

  /* ------------------------------------------------------------------ */
  /* Gestures: pan + pinch                                               */
  /* ------------------------------------------------------------------ */

  const touchPointers = () =>
    [...pointersRef.current.entries()].filter(([, p]) => p.type === "touch");

  const beginGesture = () => {
    const touches = touchPointers();
    if (touches.length < 2) return;
    const [a, b] = touches;
    gestureRef.current = {
      touchIds: [a[0], b[0]],
      startDist: Math.max(1, Math.hypot(a[1].x - b[1].x, a[1].y - b[1].y)),
      startZoom: usePdfStudio.getState().zoom,
    };
  };

  const updateGesture = () => {
    const g = gestureRef.current;
    if (!g) return;
    // View locked: pinch zoom is refused so the chosen zoom level sticks.
    if (usePdfStudio.getState().viewLocked) return;
    const pa = pointersRef.current.get(g.touchIds[0]);
    const pb = pointersRef.current.get(g.touchIds[1]);
    if (!pa || !pb) return;
    const dist = Math.max(1, Math.hypot(pa.x - pb.x, pa.y - pb.y));
    const zoom = (g.startZoom * dist) / g.startDist;
    zoomAt((pa.x + pb.x) / 2, (pa.y + pb.y) / 2, zoom);
  };

  /** Pointer velocity over the recent history window, in px/ms. */
  const panVelocity = (): { vx: number; vy: number } | null => {
    const hist = panHistoryRef.current;
    if (hist.length < 2) return null;
    const last = hist[hist.length - 1];
    let first = hist[0];
    for (const s of hist) {
      if (s.t >= last.t - PAN_VEL_WINDOW) {
        first = s;
        break;
      }
    }
    const dt = last.t - first.t;
    if (dt < 6) return null;
    return { vx: (last.x - first.x) / dt, vy: (last.y - first.y) / dt };
  };

  const doPan = (e: React.PointerEvent) => {
    const pan = panRef.current;
    const el = scrollRef.current;
    if (!pan || !el) return;
    const locked = usePdfStudio.getState().viewLocked;

    const now = performance.now();
    const dx = e.clientX - pan.x;
    const dy = e.clientY - pan.y;
    pan.x = e.clientX;
    pan.y = e.clientY;
    pan.path += Math.hypot(dx, dy);

    // Keep a short pointer history for the release-velocity calculation.
    const hist = panHistoryRef.current;
    hist.push({ x: e.clientX, y: e.clientY, t: now });
    while (hist.length > 2 && now - hist[0].t > PAN_VEL_WINDOW + 30) hist.shift();

    // Turbo: a sustained fast drag scrolls more than 1:1 so long swipes
    // really race. Hysteresis keeps it from flickering on and off.
    const vel = panVelocity();
    if (vel) {
      const speed = Math.hypot(vel.vx, vel.vy);
      if (!panTurboRef.current && speed >= PAN_TURBO_ENGAGE) panTurboRef.current = true;
      else if (panTurboRef.current && speed < PAN_TURBO_RELEASE) panTurboRef.current = false;
    }
    const gain = panTurboRef.current ? PAN_TURBO_GAIN : 1;

    el.scrollTop -= dy * gain;
    // Locked view: straight vertical scrolling only - an angled swipe can
    // never nudge the page sideways.
    if (!locked) el.scrollLeft -= dx * gain;
  };

  /** End a finger pan; hand the release velocity to the momentum engine. */
  const endPan = (allowFling: boolean) => {
    const pan = panRef.current;
    if (!pan) return;
    panRef.current = null;
    const vel = panVelocity();
    const gain = panTurboRef.current ? PAN_TURBO_GAIN : 1;
    panTurboRef.current = false;
    if (allowFling && vel) {
      requestFling(vel.vx * gain, vel.vy * gain, pan.path);
    }
  };

  /* ------------------------------------------------------------------ */
  /* Pointer event routing                                               */
  /* ------------------------------------------------------------------ */

  const onPointerDown = (e: React.PointerEvent) => {
    if (!metaRef.current) return;
    const state = usePdfStudio.getState();
    e.preventDefault();
    // Any new contact halts an in-flight momentum glide.
    stopFling();
    // Cache the wrapper rect for the whole stroke so pointer moves never
    // trigger a synchronous layout (a major source of stylus latency).
    wrapRectRef.current = wrapRef.current?.getBoundingClientRect() ?? null;

    // First stylus contact enables palm rejection automatically.
    if (e.pointerType === "pen" && !state.stylusMode) {
      state.setStylusMode(true);
      toast.info("Stylus detected", {
        description: "Palm rejection is on - fingers now scroll and zoom.",
      });
    }

    pointersRef.current.set(e.pointerId, {
      type: e.pointerType,
      x: e.clientX,
      y: e.clientY,
    });

    if (e.pointerType === "pen" || e.pointerType === "mouse") {
      if (drawingRef.current) finalizeDrawing();
      if (eraserRef.current) finalizeErase();
      if (state.activeTool === "eraser") beginErase(e);
      else beginDrawing(e);
      try {
        wrapRef.current?.setPointerCapture(e.pointerId);
      } catch {
        /* capture is an optimization; events still route to the wrapper */
      }
      return;
    }

    if (e.pointerType !== "touch") return;

    const touches = touchPointers();
    if (touches.length >= 2) {
      // A second finger landed: abort any finger stroke, start a gesture.
      if (drawingRef.current && drawingRef.current.pointerType === "touch") {
        cancelDrawing();
      }
      if (eraserRef.current && eraserRef.current.pointerType === "touch") {
        finalizeErase();
      }
      panRef.current = null;
      beginGesture();
    } else if (touches.length === 1) {
      if (state.stylusMode || state.activeTool === PAN_TOOL) {
        panRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, path: 0 };
        panHistoryRef.current = [{ x: e.clientX, y: e.clientY, t: performance.now() }];
        panTurboRef.current = false;
      } else if (state.activeTool === "eraser") {
        beginErase(e);
      } else {
        beginDrawing(e);
      }
    }
    try {
      wrapRef.current?.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const rec = pointersRef.current.get(e.pointerId);
    if (rec) {
      rec.x = e.clientX;
      rec.y = e.clientY;
    }

    if (eraserRef.current?.pointerId === e.pointerId) {
      extendErase(e);
      return;
    }
    if (drawingRef.current?.pointerId === e.pointerId) {
      extendDrawing(e);
      return;
    }
    if (gestureRef.current && e.pointerType === "touch") {
      updateGesture();
      return;
    }
    if (panRef.current?.pointerId === e.pointerId) {
      doPan(e);
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointersRef.current.delete(e.pointerId);

    if (eraserRef.current?.pointerId === e.pointerId) {
      finalizeErase();
    } else if (drawingRef.current?.pointerId === e.pointerId) {
      finalizeDrawing();
    } else if (panRef.current?.pointerId === e.pointerId) {
      endPan(true);
    }

    if (gestureRef.current) {
      if (touchPointers().length < 2) {
        gestureRef.current = null;
      }
    }
  };

  const onPointerCancel = (e: React.PointerEvent) => {
    pointersRef.current.delete(e.pointerId);

    if (eraserRef.current?.pointerId === e.pointerId) {
      // Keep what was erased so far, same as a normal lift.
      finalizeErase();
    } else if (drawingRef.current?.pointerId === e.pointerId) {
      // Keep the partial ink, same as a normal lift.
      finalizeDrawing();
    } else if (panRef.current?.pointerId === e.pointerId) {
      // The system took the gesture over - no fling from a cancel.
      endPan(false);
    }

    if (gestureRef.current) {
      if (touchPointers().length < 2) {
        gestureRef.current = null;
      }
    }
  };

  /* If this card virtualizes away mid-pan (turbo can outrun the render
   * window on very long swipes), hand the in-flight gesture to the viewer
   * so the momentum still happens - the engine lives on the scroll
   * container, which never unmounts while the document is open. */
  useEffect(
    () => () => {
      // Commit any in-flight eraser gesture so live canvas changes never
      // lose their single undo step if the card unmounts mid-drag.
      finalizeErase();
      const pan = panRef.current;
      if (!pan) return;
      panRef.current = null;
      const vel = panVelocity();
      const gain = panTurboRef.current ? PAN_TURBO_GAIN : 1;
      panTurboRef.current = false;
      if (vel) requestFling(vel.vx * gain, vel.vy * gain, pan.path);
    },
    [requestFling, finalizeErase]
  );

  /* ------------------------------------------------------------------ */

  const activeTool = usePdfStudio((s) => s.activeTool);
  const cursor =
    activeTool === PAN_TOOL
      ? "grab"
      : activeTool === "eraser"
        ? "cell"
        : "crosshair";

  return (
    <div
      ref={cardRef}
      data-page-card={origIdx}
      className="relative isolate bg-white shadow-lg ring-1 ring-black/10 select-none"
      style={{
        width,
        aspectRatio: dims ? `${dims.w} / ${dims.h}` : "0.707",
        maxWidth: "none",
      }}
    >
      <canvas ref={baseRef} className="absolute inset-0 h-full w-full" />
      {/* Opaque pen/laser/cover ink sits below the marker layer so that a
          highlighter or shape drawn over a covered area stays visible. */}
      <canvas ref={penRef} className="absolute inset-0 h-full w-full" />
      {/* Blend mode is set per page after sampling the rendered pixels:
          multiply keeps text readable on light pages, screen makes the
          marker glow on dark lecture slides. The blend backdrop now also
          contains the cover strokes, so highlighting over a covered area
          shows the marker color instead of the cover's dark paint. */}
      <canvas
        ref={inkRef}
        className="absolute inset-0 h-full w-full"
        style={{ mixBlendMode: "multiply" }}
      />
      <canvas ref={scratchRef} className="absolute inset-0 h-full w-full" />
      <div
        ref={wrapRef}
        data-testid={`ink-layer-${origIdx}`}
        className="absolute inset-0"
        style={{ touchAction: "none", cursor }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onContextMenu={(e) => e.preventDefault()}
      />
      <div className="pointer-events-none absolute bottom-1 right-1 rounded bg-black/40 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white">
        {displayNo}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------- */
/* Canvas primitives                                                    */
/* -------------------------------------------------------------------- */

function drawDot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  color: string,
  ps: number
) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x * ps, y * ps, Math.max(0.5, (w * ps) / 2), 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawSegment(
  ctx: CanvasRenderingContext2D,
  a: StrokePoint,
  b: StrokePoint,
  color: string,
  ps: number
) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(0.5, ((a.w + b.w) / 2) * ps);
  ctx.beginPath();
  ctx.moveTo(a.x * ps, a.y * ps);
  ctx.lineTo(b.x * ps, b.y * ps);
  ctx.stroke();
  ctx.restore();
}

/** Draw a committed stroke. Uniform width -> one path (uniform alpha). */
function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, ps: number) {
  if (stroke.tool === "laser") {
    drawLaserStroke(ctx, stroke, ps);
    return;
  }
  if (stroke.tool === "shape") {
    drawShapeStroke(ctx, stroke, ps);
    return;
  }

  const pts = stroke.points;
  if (!pts.length) return;

  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = stroke.tool === "highlighter" || stroke.tool === "cover" ? stroke.opacity : 1;

  if (pts.length === 1) {
    const p = pts[0];
    ctx.beginPath();
    ctx.arc(p.x * ps, p.y * ps, Math.max(0.5, (p.w * ps) / 2), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  const uniform = pts.every((p) => Math.abs(p.w - pts[0].w) < 0.02);
  if (uniform) {
    ctx.lineWidth = Math.max(0.5, pts[0].w * ps);
    ctx.beginPath();
    ctx.moveTo(pts[0].x * ps, pts[0].y * ps);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x * ps, pts[i].y * ps);
    ctx.stroke();
  } else {
    for (let i = 0; i < pts.length - 1; i++) {
      drawSegment(ctx, pts[i], pts[i + 1], stroke.color, ps);
    }
  }
  ctx.restore();
}

/**
 * Shapes are vector outlines defined by the two drag anchors. The outline is
 * stroked once per shape, so a translucent outline keeps a uniform opacity
 * even at 200 pt (no per-segment alpha joins). Rectangles and ovals span the
 * bounding box of the two anchors; a line joins them directly.
 */
function drawShapeStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, ps: number) {
  const pts = stroke.points;
  if (pts.length < 2) return;
  const a = pts[0];
  const b = pts[1];
  const x1 = a.x * ps;
  const y1 = a.y * ps;
  const x2 = b.x * ps;
  const y2 = b.y * ps;
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const w = Math.abs(x2 - x1);
  const h = Math.abs(y2 - y1);

  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, stroke.opacity));
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineWidth = Math.max(0.5, stroke.width * ps);
  ctx.lineCap = "round";
  // Round joins give every outline - especially rectangles - a natural
  // rounded corner instead of sharp miter spikes at thick stroke widths.
  ctx.lineJoin = "round";
  ctx.beginPath();

  if (stroke.shape === "rect") {
    ctx.rect(left, top, w, h);
    ctx.stroke();
  } else if (stroke.shape === "oval") {
    if (w < 0.5 || h < 0.5) {
      // Degenerate drag: a dot reads better than an invisible ellipse.
      ctx.arc((x1 + x2) / 2, (y1 + y2) / 2, Math.max(0.5, ctx.lineWidth / 2), 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * The permanent laser: concentric round-cap passes (halo -> glow -> core ->
 * white-hot center) over the exact same point path, matching LASER_PASSES
 * used by the PDF exporter one-for-one.
 */
function drawLaserStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, ps: number) {
  const pts = stroke.points;
  if (!pts.length) return;

  const uniform = pts.every((p) => Math.abs(p.w - pts[0].w) < 0.02);
  for (const pass of LASER_PASSES) {
    const color = pass.hot ? lightenHex(stroke.color, pass.hot) : stroke.color;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalAlpha = pass.alpha;

    if (pts.length === 1) {
      const p = pts[0];
      ctx.beginPath();
      ctx.arc(
        p.x * ps,
        p.y * ps,
        Math.max(0.5, (p.w * pass.mult * ps) / 2),
        0,
        Math.PI * 2
      );
      ctx.fill();
    } else if (uniform) {
      ctx.lineWidth = Math.max(0.5, pts[0].w * pass.mult * ps);
      ctx.beginPath();
      ctx.moveTo(pts[0].x * ps, pts[0].y * ps);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x * ps, pts[i].y * ps);
      ctx.stroke();
    } else {
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        ctx.lineWidth = Math.max(0.5, ((a.w + b.w) / 2) * pass.mult * ps);
        ctx.beginPath();
        ctx.moveTo(a.x * ps, a.y * ps);
        ctx.lineTo(b.x * ps, b.y * ps);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

export type { ToolId };

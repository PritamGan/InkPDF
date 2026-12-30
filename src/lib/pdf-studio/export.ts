/**
 * Flattens ink annotations into a new PDF file.
 *
 * The highlighter AND shapes are exported as ONE raster layer per page,
 * built with the exact same knockout compositing the screen renderer uses
 * (see highlight.ts): every stroke first erases its own footprint, then
 * repaints at its own opacity. Overlapping ink - two highlighters, two
 * shapes, or a highlighter crossing a shape - therefore shows the newest
 * stroke at uniform opacity in the saved PDF too, never the cloudy,
 * doubly-opaque compounding that per-stroke translucent vectors produce.
 * The layer is embedded as a PNG with a Multiply blend on light pages and
 * Screen on dark pages, mirroring the on-screen canvas compositing 1:1.
 * It is drawn AFTER the vector pen/laser/cover strokes, exactly like the
 * screen layer stack, so highlighting or shaping over a covered area stays
 * visible instead of being hidden by the opaque cover paint.
 *
 * Pen strokes stay pure vectors (round caps, per-segment width for stylus
 * pressure) drawn directly in PDF user space. Laser strokes re-create the
 * glow with the same concentric passes the canvas renderer uses
 * (LASER_PASSES), so what you see is what you save. Cover strokes are opaque
 * background-color vectors.
 *
 * Page coordinates flow: strokes are recorded in page-viewport units at
 * scale 1 (which equal PDF points). The pdf.js viewport transform maps them
 * back into unrotated PDF user space, handling page rotation and non-zero
 * box origins automatically - the raster layer uses the same matrix, so
 * vector ink and highlight raster land on identical coordinates.
 */
import { LASER_PASSES, hexToRgb, Stroke } from "./types";
import { lightenHex } from "./color";
import { knockoutStroke } from "./highlight";

export interface ExportViewport {
  convertToPdfPoint(x: number, y: number): number[];
  /** pdf.js scale-1 viewport transform [a,b,c,d,e,f], PDF user space -> viewport space. */
  transform: number[];
  /** User-space view rect [x0, y0, x1, y1] (pdf.js viewport.viewBox == page.view). */
  viewBox: number[];
}

export interface ExportPageBackground {
  /** Dominant page background color (used for cover's auto mode parity). */
  color: string;
  /** Dark pages flip the highlighter to Screen blending. */
  dark: boolean;
}

export interface ExportOptions {
  /** Pristine bytes of the original file. */
  originalBytes: Uint8Array;
  /** Display order of original 0-based page indices. */
  pageOrder: number[];
  strokesByPage: Record<number, Stroke[]>;
  /** Resolves a scale-1 viewport converter for an original page index. */
  getViewport: (origPageIndex: number) => Promise<ExportViewport>;
  /**
   * Resolves the sampled background of an original page index. Only called
   * for pages that carry highlighter ink.
   */
  getPageBackground: (origPageIndex: number) => Promise<ExportPageBackground>;
}

export async function buildAnnotatedPdf(options: ExportOptions): Promise<Uint8Array> {
  const { PDFDocument, BlendMode, LineCapStyle, rgb } = await import("pdf-lib");
  const { originalBytes, pageOrder, strokesByPage, getViewport, getPageBackground } = options;

  const source = await PDFDocument.load(originalBytes, {
    ignoreEncryption: true,
  });
  const output = await PDFDocument.create();

  for (const origIdx of pageOrder) {
    const [copied] = await output.copyPages(source, [origIdx]);
    output.addPage(copied);
  }

  for (let displayIdx = 0; displayIdx < pageOrder.length; displayIdx++) {
    const origIdx = pageOrder[displayIdx];
    const strokes = strokesByPage[origIdx];
    if (!strokes || strokes.length === 0) continue;

    const page = output.getPage(displayIdx);
    const viewport = await getViewport(origIdx);

    /* ---- 1. Highlighter + shapes: build the knockout raster ---- */
    const knockoutStrokes = strokes.filter(
      (s) => s.tool === "highlighter" || s.tool === "shape"
    );
    let highlightPng: Uint8Array | null = null;
    let highlightDark = false;
    if (knockoutStrokes.length > 0) {
      // Dark slides flip the layer to Screen so it glows like a marker on a
      // chalkboard instead of vanishing under Multiply. Drawing shapes into
      // the same layer gives them the highlighter's last-writer-wins
      // behaviour: a highlighter crossing a shape outline never compounds
      // into a darker patch.
      const background = await getPageBackground(origIdx);
      highlightDark = background.dark;
      highlightPng = await rasterizeHighlightLayer(knockoutStrokes, viewport);
    }

    /* ---- 2. Pen / laser / cover: vector strokes (original order) ---- */
    for (const stroke of strokes) {
      if (stroke.tool === "highlighter" || stroke.tool === "shape") continue;
      const { r, g, b } = hexToRgb(stroke.color);
      const color = rgb(r, g, b);
      const isCover = stroke.tool === "cover";
      const opacity = isCover ? stroke.opacity : 1;
      const pts = stroke.points;

      if (stroke.tool === "laser") {
        // Concentric glow passes: halo, glow, core, white-hot center.
        for (const pass of LASER_PASSES) {
          const passHex = pass.hot
            ? lightenHex(stroke.color, pass.hot)
            : stroke.color;
          const { r: pr, g: pg, b: pb } = hexToRgb(passHex);
          const passColor = rgb(pr, pg, pb);
          const segCount = Math.max(1, pts.length - 1);
          for (let k = 0; k < segCount; k++) {
            const a = pts[k];
            const bpt = pts.length > 1 ? pts[k + 1] : pts[0];
            const [x1, y1] = viewport.convertToPdfPoint(a.x, a.y);
            const [x2, y2] = viewport.convertToPdfPoint(bpt.x, bpt.y);
            page.drawLine({
              start: { x: x1, y: y1 },
              end:
                pts.length > 1
                  ? { x: x2, y: y2 }
                  : { x: x1 + 0.01, y: y1 },
              thickness: ((a.w + bpt.w) / 2) * pass.mult,
              color: passColor,
              opacity: pass.alpha,
              blendMode: undefined,
              lineCap: LineCapStyle.Round,
            });
          }
        }
        continue;
      }

      if (pts.length === 1) {
        // Tap dot: render as a tiny segment so it becomes visible ink.
        const [x, y] = viewport.convertToPdfPoint(pts[0].x, pts[0].y);
        page.drawLine({
          start: { x, y },
          end: { x: x + 0.01, y: y },
          thickness: pts[0].w,
          color,
          opacity,
          blendMode: undefined,
          lineCap: LineCapStyle.Round,
        });
        continue;
      }

      for (let k = 0; k < pts.length - 1; k++) {
        const a = pts[k];
        const b = pts[k + 1];
        const [x1, y1] = viewport.convertToPdfPoint(a.x, a.y);
        const [x2, y2] = viewport.convertToPdfPoint(b.x, b.y);
        page.drawLine({
          start: { x: x1, y: y1 },
          end: { x: x2, y: y2 },
          thickness: (a.w + b.w) / 2,
          color,
          opacity,
          blendMode: undefined,
          lineCap: LineCapStyle.Round,
        });
      }
    }

    /* ---- 3. Highlighter + shapes raster ON TOP of pen/cover ---- */
    if (highlightPng) {
      const img = await output.embedPng(highlightPng);
      const [x0, y0, x1, y1] = viewport.viewBox;
      page.drawImage(img, {
        x: x0,
        y: y0,
        width: x1 - x0,
        height: y1 - y0,
        blendMode: highlightDark ? BlendMode.Screen : BlendMode.Multiply,
      });
    }
  }

  return output.save({ useObjectStreams: false });
}

/* -------------------------------------------------------------------- */
/* Highlight raster layer                                               */
/* -------------------------------------------------------------------- */

/** Keep the per-page raster under ~4 MP (A4 at 2x is ~2 MP). */
const MAX_RASTER_PIXELS = 4_000_000;
/** Raster resolution in pixels per PDF point (2 == 144 dpi). */
const RASTER_SCALE = 2;

/**
 * Renders all highlighter AND shape strokes of one page into a transparent
 * PNG using the shared knockout renderer. Because both tools share this
 * layer, overlapping translucent ink always resolves to one uniform opacity
 * instead of stacking. The canvas is oriented in unrotated PDF user space
 * (covering the page's view rect), so the PNG can be embedded with a plain
 * axis-aligned drawImage and lands perfectly even on rotated pages.
 */
async function rasterizeHighlightLayer(
  strokes: Stroke[],
  vp: ExportViewport
): Promise<Uint8Array> {
  const [x0, y0, x1, y1] = vp.viewBox;
  const uw = Math.max(1, x1 - x0);
  const uh = Math.max(1, y1 - y0);
  let scale = Math.min(RASTER_SCALE, Math.sqrt(MAX_RASTER_PIXELS / (uw * uh)));
  scale = Math.max(0.75, scale);
  const cw = Math.max(1, Math.round(uw * scale));
  const ch = Math.max(1, Math.round(uh * scale));

  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2d context unavailable");

    // Matrix mapping stroke viewport coords (y down) -> raster pixels, via
    // the inverse pdf.js viewport transform (viewport -> user space, y up)
    // and then the user-space view rect scaled to pixels (y down again).
    // pdf.js affine convention: [a,b,c,d,e,f] maps (x,y) -> (a*x + c*y + e,
    // b*x + d*y + f), identical to canvas setTransform - so the composed
    // matrix can be handed to setTransform unchanged.
    const inv = invertAffine(vp.transform);
    ctx.setTransform(
      scale * inv[0],
      -scale * inv[1],
      scale * inv[2],
      -scale * inv[3],
      scale * (inv[4] - x0),
      scale * (y1 - inv[5])
    );

    for (const stroke of strokes) knockoutStroke(ctx, stroke);

    const blob = await new Promise<Blob | null>((res) =>
      canvas.toBlob(res, "image/png")
    );
    if (!blob) throw new Error("PNG encoding failed");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Inverts a pdf.js affine [a,b,c,d,e,f] (same convention as setTransform). */
function invertAffine(t: number[]): number[] {
  const [a, b, c, d, e, f] = t;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0) return [1, 0, 0, 1, 0, 0];
  return [
    d / det,
    -b / det,
    -c / det,
    a / det,
    (c * f - d * e) / det,
    (b * e - a * f) / det,
  ];
}

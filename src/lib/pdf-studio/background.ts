/**
 * Per-page background analysis for dark lecture slides.
 *
 * The user's notes are lecture slides on dark backgrounds (black, dark blue,
 * dark brown) with light handwriting. Two tools depend on knowing what the
 * page looks like:
 *
 *  - Highlighter: on dark pages a classic multiply blend swallows the ink
 *    (dark x dark = darker), so the ink layer flips to `screen`, which makes
 *    the marker glow over the slide exactly like a real highlighter on a
 *    chalkboard. Light pages keep `multiply` so text stays readable.
 *
 *  - Cover: its "auto" mode paints with the page's dominant background
 *    color, so swiping over a lengthy passage simply melts it into the
 *    background - the shortest path to "make lengthy notes short".
 *
 * Sampling works on the *rendered pixels* (never on PDF internals), so it
 * works identically for vector slides, scanned images and photo backgrounds.
 *
 * The cache is keyed by original page index and must be reset whenever a new
 * document is opened (the store's openDocument does exactly that).
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { rgb255ToHex } from "./color";

export interface PageBackground {
  /** Dominant background color, "#rrggbb". */
  color: string;
  /** True when the dominant background is dark (screen-blend territory). */
  dark: boolean;
}

const cache = new Map<number, PageBackground>();

export function resetBackgroundCache(): void {
  cache.clear();
}

export function getCachedBackground(origIdx: number): PageBackground | undefined {
  return cache.get(origIdx);
}

export function setPageBackground(origIdx: number, bg: PageBackground): void {
  cache.set(origIdx, bg);
}

/** Luminance of the dominant color below this -> treat page as dark. */
const DARK_LUMINANCE_THRESHOLD = 0.5;

/**
 * Analyzes a rendered page canvas: downsamples to ~2k pixels, bins the
 * colors into 5-bit-per-channel buckets and picks the most frequent bucket.
 * Transparent pixels count as white (the page card behind the canvas).
 */
export function sampleCanvasBackground(
  canvas: HTMLCanvasElement
): PageBackground | null {
  if (canvas.width < 2 || canvas.height < 2) return null;
  const W = 48;
  const H = Math.max(1, Math.round((W * canvas.height) / canvas.width));
  let off: HTMLCanvasElement | null = null;
  try {
    off = document.createElement("canvas");
    off.width = W;
    off.height = H;
    const ctx = off.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;

    const bins = new Map<number, { n: number; r: number; g: number; b: number }>();
    for (let i = 0; i < data.length; i += 4) {
      // Transparent render -> visually the white page card behind it.
      const r = data[i + 3] < 128 ? 255 : data[i];
      const g = data[i + 3] < 128 ? 255 : data[i + 1];
      const b = data[i + 3] < 128 ? 255 : data[i + 2];
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const bin = bins.get(key);
      if (bin) {
        bin.n++;
        bin.r += r;
        bin.g += g;
        bin.b += b;
      } else {
        bins.set(key, { n: 1, r, g, b });
      }
    }

    let best: { n: number; r: number; g: number; b: number } | null = null;
    for (const bin of bins.values()) {
      if (!best || bin.n > best.n) best = bin;
    }
    if (!best) return null;
    const r = Math.round(best.r / best.n);
    const g = Math.round(best.g / best.n);
    const b = Math.round(best.b / best.n);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    return { color: rgb255ToHex({ r, g, b }), dark: lum < DARK_LUMINANCE_THRESHOLD };
  } catch {
    return null;
  } finally {
    if (off) {
      off.width = 0;
      off.height = 0;
    }
  }
}

/**
 * Renders a page at thumbnail scale and samples it. Used by the exporter as
 * a fallback for pages whose full-size render was never seen (practically
 * never - you cannot draw on a page without rendering it first).
 */
export async function detectPageBackground(
  pdfDoc: PDFDocumentProxy,
  origIdx: number
): Promise<PageBackground> {
  const cached = cache.get(origIdx);
  if (cached) return cached;

  const page = await pdfDoc.getPage(origIdx + 1);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = 96 / Math.max(vp1.width, vp1.height);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(2, Math.floor(vp.width));
  canvas.height = Math.max(2, Math.floor(vp.height));
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const bg = sampleCanvasBackground(canvas) ?? { color: "#ffffff", dark: false };
    cache.set(origIdx, bg);
    return bg;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

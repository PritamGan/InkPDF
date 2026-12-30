# InkPDF

A tablet-first PDF annotation app that runs entirely in the browser. Open a PDF
from your device, mark it up with pens, highlighters and shapes, erase what you
don't need, delete pages, and export an annotated copy — all locally. Files
never leave the device.

Built with a stylus + touch tablet in mind (tested on a OnePlus Pad 2), and
works in any modern browser: Chrome/Edge on Android, desktop
Chrome/Firefox/Safari.

## Features

| Tool | Details |
|---|---|
| **Pen** | 0.5–48 pt, stylus pressure support, full-spectrum color wheel + 6 quick presets, last 3 recent colors |
| **Laser pen** | Permanent glowing laser strokes (halo → glow → core → white-hot center) in 4 concentric passes, 0.5–48 pt, same color options as the pen |
| **Highlighter** | 4–200 pt, 10–100 % opacity, highlighter palette + full color wheel. Blend mode adapts per page: *multiply* on light pages so text stays readable, *screen* on dark slides so the marker glows. Overlapping highlighter strokes never compound — newest wins at one uniform opacity |
| **Shapes** | Line, rounded rectangle and oval outlines, 4–200 pt, adjustable opacity, same palette as the highlighter. Shapes share the highlighter knockout layer so overlaps stay uniform, on screen and in the exported PDF |
| **Cover** | 4–120 pt, 10–100 % opacity. **Auto** mode samples each page's own background color so swiping over text hides it; manual colors are also available. Highlighter/shape ink drawn after covering stays visible on top |
| **Eraser** | 4–120 pt. **Area erase** for pen, laser and cover strokes (splits the stroke, leaving the rest intact). **Whole-stroke erase** for highlighters and shapes when touched — tested against real geometry (thick highlighter bands, line segments, rectangle borders only, oval outlines), never the bounding box. Each drag is one undo step |
| **Annotations remembered** | Closing a document archives its editable strokes, page order and history in IndexedDB, keyed by a SHA-256 fingerprint of the original PDF. Reopening the same PDF (even renamed) restores everything in editable form — erase, add more, undo/redo, export. Multiple documents keep separate archives |
| **Crash recovery** | The active document is continuously mirrored to IndexedDB, so a reload, rotation crash or renderer restart restores the session where you left off |
| **Undo / Redo** | Covers every stroke, eraser gesture and page deletion (Ctrl+Z / Ctrl+Y on keyboards) |
| **Delete page** | Remove the current page from the top bar or any page from the pages panel — undoable |
| **Save PDF** | Exports a new PDF with the original pages in display order: pen/laser/cover as vectors, highlighter/shapes as a knockout raster with Multiply/Screen blending matching the screen. The original file is never modified |
| **Viewer** | Fit-width default, zoom 0.5–4×, pinch zoom around the gesture midpoint, momentum scrolling, virtualized page rendering, thumbnail rail with per-page delete, view lock |
| **Offline / PWA** | Installable with a service worker cache; no server or network calls at runtime |

### Input model

- **Stylus or mouse** always draws / erases (pen follows pressure). The first
  stylus contact enables palm rejection automatically, after which fingers
  scroll and zoom.
- **Without a stylus**, a single finger draws / erases and two fingers pan or
  pinch-zoom.
- Tapping the active tool button again toggles its settings panel.
- The **rainbow-ring swatch** opens the full-spectrum color picker (SV square,
  hue slider, exact hex input). Colors apply live and are remembered in each
  tool's recent colors.
- The **Cover** tool's **Auto** chip re-enables page-background matching; picking
  a swatch switches to a manual color.
- Closing a document with unsaved-to-PDF changes asks whether to save a PDF
  copy; either way the annotations stay saved in InkPDF for that document.

## Running locally

Requirements: Node.js 20.9+ (or Bun 1.1+).

```bash
npm install        # or: bun install
npm run dev        # or: bun run dev
```

Open http://localhost:3000.

The `postinstall` hook copies the pdf.js worker, CMap files and standard fonts
from `node_modules/pdfjs-dist` into `public/`. If you install with
`--ignore-scripts`, run that copy step manually or reinstall without skipping
scripts.

Production build:

```bash
npm run build && npm start
```

### Static / offline export

```bash
NEXT_EXPORT=1 npm run build     # or: npm run build:static
```

This writes a fully static site to `out/` (root-relative assets, no server
required) that can be hosted on any static host or embedded in an offline
wrapper. The service worker registers on HTTPS origins and caches the shell
after the first visit.

## Tech stack

- **Next.js 16** (App Router) + **React 19** + **TypeScript**
- **Tailwind CSS 4** + a handful of `shadcn/ui` (Radix) primitives
- **pdf.js (pdfjs-dist 4.10)** — rendering PDF pages and text selection-free canvas view
- **pdf-lib** — writing annotations and reordered pages into the exported PDF
- **Zustand** — application state (strokes, history, tools, view)
- **IndexedDB** — active-session recovery and per-document annotation archive

## How it works

### Rendering layers (per page)

1. **Base canvas** — the PDF page rendered by pdf.js.
2. **Pen canvas** — pen, laser and cover strokes (opaque paint, chronological).
3. **Ink canvas** — highlighter and shape strokes, blended with `mix-blend-mode`
   (`multiply` on light pages, `screen` on dark pages). Sits above the pen canvas
   so highlighting/shaping over a covered area shows on top of the cover.
4. **Scratch canvas** — live preview for laser/cover/shape while the pointer is down.

Highlighter and shape strokes use **knockout compositing**: each stroke first
erases its own footprint (`destination-out`) and then repaints at its opacity.
Every point ends up at exactly the stroke's own opacity, so overlapping or
self-intersecting translucent ink never turns cloudy or brighter.

### Eraser

- Freehand tools (pen, laser, cover) are **area-erased** with exact segment
  geometry: the eraser capsule is intersected with each stroke segment and the
  remaining pieces are emitted as independent strokes (pressure, color, tool and
  laser glow are preserved).
- Highlighter and shape strokes are removed **whole** on touch. Hit-testing uses
  the actual rendered footprint, including highlighter thickness and round caps,
  line capsules, the four edges of a rectangle (not its interior) and a sampled
  oval outline.
- A whole drag is committed as one `replaceStrokes` history action, so undo and
  redo restore the exact before/after stroke lists.

### Saving to PDF

`buildAnnotatedPdf` copies the original pages in display order with pdf-lib.
Pen, laser and cover strokes are drawn directly in PDF user space (laser recreates
its glow with the same concentric passes as the canvas). Highlighter and shapes
are rasterized once per page through the same knockout renderer used on screen
and embedded as a PNG with Multiply or Screen blending. Page coordinates come
from the pdf.js viewport matrix, so rotated pages and non-zero crop boxes stay
aligned.

### Persistence

- **Active session** (`pdf` + `state` records in IndexedDB): mirrors the open
  document and its strokes after edits, plus on page hide/unload. Restored on boot
  after a crash, reload or renderer restart.
- **Per-document archive** (`doc:<sha256>` records): written when a document is
  closed, containing editable strokes, page order and undo/redo history. When the
  same PDF is opened again, its fingerprint is computed from the file bytes and
  the archive is loaded back into the editor. The active-session records are
  cleared on close; other documents' archives are untouched.
- **Settings** (tool colors, widths, opacity, shape kind, cover auto, eraser size)
  are stored in `localStorage`.

### Performance

- Strokes are vectors in PDF-point space, independent of zoom.
- Live redraws are coalesced into one `requestAnimationFrame`; scratch clearing
  only covers the live stroke's footprint.
- Committing a single new stroke draws just that stroke instead of repainting the
  whole page; undo/redo and eraser edits repaint the affected page.
- Pages render only when near the viewport; off-screen canvases release their
  pixel buffers.
- Autosave debounces ink changes and rewrites the PDF blob only when the document
  changes.

## Project layout

```
src/
  app/
    layout.tsx                metadata, fonts, global toaster
    page.tsx                  renders the studio
    globals.css               Tailwind 4 theme + app styles
  components/
    pdf-studio/
      PdfStudio.tsx           document lifecycle, open/save/close, archive lookup
      Landing.tsx             file picker / drag & drop / sample document
      TopBar.tsx              undo, redo, zoom, lock, pages, delete, close, save
      BottomToolbar.tsx       tool buttons + settings panel + color wheel host
      ColorWheelPicker.tsx    full-spectrum HSV picker (SV square, hue, hex)
      PagesViewer.tsx         scroll container, momentum, zoom, virtualization
      PageCard.tsx            canvases, pointer/stylus/gesture engine, eraser gesture
      ThumbRail.tsx           thumbnails panel with per-page delete
    ui/                       trimmed shadcn/Radix primitives used by the app
  lib/
    pdf-studio/
      types.ts                shared types, presets, constants, history actions
      store.ts                Zustand store (strokes, history, tools, view)
      highlight.ts            knockout rendering for highlighter + shapes
      erase.ts                eraser geometry and stroke splitting
      export.ts               buildAnnotatedPdf — the PDF export pipeline
      session.ts              active session + per-document archive (IndexedDB)
      background.ts           page background sampling (dark/light, cover auto)
      color.ts                HSV ↔ RGB ↔ hex math
      pdfjs.ts                lazy browser-only pdf.js loader
    utils.ts                  cn() class merge helper
public/
  icons/                      app/PWA icons
  samples/sample.pdf          bundled sample document
  pdfjs/                      pdf.js CMaps and standard fonts (copied postinstall)
  pdf.worker.min.mjs          pdf.js worker (copied postinstall)
  favicon.svg, manifest.webmanifest, sw.js, robots.txt
```

## Browser support

Modern Chromium, Firefox and Safari with Canvas 2D, Pointer Events, IndexedDB
and Web Crypto (falls back to a deterministic hash if SubtleCrypto is
unavailable). On iOS Safari, PWA installation and background retention follow
the browser's own limits.

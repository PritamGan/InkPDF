"use client";

/**
 * Slide-in pages rail: readable, aspect-correct thumbnails of every page in
 * display order with a per-page delete button. This is the "delete any
 * page" surface and the fast way to jump around a large PDF.
 *
 * v2 fixes:
 *  - thumbnails use each page's REAL aspect ratio (dark lecture slides are
 *    landscape; the old fixed portrait box squeezed them horizontally)
 *  - three rail sizes (S / M / L) so thumbs can be made properly readable;
 *    the choice is remembered in localStorage
 *  - thumbnails render lazily (IntersectionObserver on the rail's scroller)
 *    and release their canvas when scrolled far away, so even 500-page
 *    documents stay fast and light
 *  - the active page's thumbnail auto-scrolls into view
 */
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { Loader2, Trash2 } from "lucide-react";
import { usePdfStudio } from "@/lib/pdf-studio/store";
import { cn } from "@/lib/utils";

const RAIL_STORAGE_KEY = "inkpdf.rail.v1";

type RailSize = "s" | "m" | "l";

const RAIL_SIZES: Record<RailSize, { railClass: string; thumbW: number }> = {
  // thumbW matches the rail's inner content width (rail - px-2 padding)
  // so canvas pixels line up 1:1 with CSS pixels at dpr 1 (2x on tablets).
  s: { railClass: "w-36", thumbW: 126 },
  m: { railClass: "w-56", thumbW: 206 },
  l: { railClass: "w-72", thumbW: 270 },
};

const RAIL_SIZE_ORDER: RailSize[] = ["s", "m", "l"];

function loadRailSize(): RailSize {
  try {
    const raw = window.localStorage.getItem(RAIL_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as { size?: unknown }) : null;
    if (parsed && RAIL_SIZE_ORDER.includes(parsed.size as RailSize)) {
      return parsed.size as RailSize;
    }
  } catch {
    /* corrupted - default below */
  }
  return "m";
}

function persistRailSize(size: RailSize) {
  try {
    window.localStorage.setItem(RAIL_STORAGE_KEY, JSON.stringify({ size }));
  } catch {
    /* private mode etc. */
  }
}

function Thumb({
  pdfDoc,
  origIdx,
  displayNo,
  active,
  visible,
  dims,
  thumbW,
  observer,
  onClick,
  onDelete,
}: {
  pdfDoc: PDFDocumentProxy;
  origIdx: number;
  displayNo: number;
  active: boolean;
  visible: boolean;
  dims: { w: number; h: number } | undefined;
  thumbW: number;
  observer: IntersectionObserver | null;
  onClick: () => void;
  onDelete: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const [status, setStatus] = useState<"idle" | "rendering" | "done" | "error">("idle");

  /* Lazily render the thumbnail when it comes near the rail's viewport and
   * release the canvas again when it scrolls far away (bounded memory). */
  useEffect(() => {
    const el = btnRef.current;
    if (!el || !observer) return;
    observer.observe(el);
    return () => observer.unobserve(el);
  }, [observer]);

  useEffect(() => {
    let cancelled = false;
    let task: { cancel: () => void } | null = null;

    if (!visible) {
      // Far out of view: give the pixels back to the GPU.
      const c = canvasRef.current;
      if (c) {
        c.width = 0;
        c.height = 0;
      }
      setStatus("idle");
      return;
    }

    (async () => {
      try {
        setStatus("rendering");
        const page = await pdfDoc.getPage(origIdx + 1);
        if (cancelled || !canvasRef.current) return;
        const vp1 = page.getViewport({ scale: 1 });
        // Render at up to 2x for crisp thumbs; only a handful are alive at
        // once (the rest are released above), so this stays cheap.
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const scale = (thumbW * dpr) / vp1.width;
        const vp = page.getViewport({ scale });
        const canvas = canvasRef.current;
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const renderTask = page.render({ canvasContext: ctx, viewport: vp });
        task = renderTask;
        await renderTask.promise;
        if (!cancelled) setStatus("done");
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();

    return () => {
      cancelled = true;
      try {
        task?.cancel();
      } catch {
        /* finished */
      }
    };
  }, [visible, pdfDoc, origIdx, thumbW]);

  return (
    <div className="group relative">
      <button
        ref={btnRef}
        type="button"
        data-testid={`thumb-${origIdx}`}
        data-thumb-active={active ? "true" : undefined}
        onClick={onClick}
        className={cn(
          "block w-full overflow-hidden rounded-lg border-2 bg-white transition-colors",
          active ? "border-amber-500" : "border-zinc-200 hover:border-zinc-400"
        )}
        style={{ aspectRatio: dims ? `${dims.w} / ${dims.h}` : "0.707" }}
        aria-label={`Go to page ${displayNo}`}
      >
        {(status === "rendering" || status === "idle" || status === "error") && (
          <span className="flex h-full w-full items-center justify-center">
            {status === "error" ? (
              <span className="text-[10px] font-medium text-zinc-400">?</span>
            ) : (
              <Loader2 className="h-4 w-4 animate-spin text-zinc-400" />
            )}
          </span>
        )}
        <canvas
          ref={canvasRef}
          className={cn("h-full w-full", status === "done" ? "block" : "hidden")}
        />
      </button>
      <span className="pointer-events-none absolute left-1 top-1 rounded bg-black/55 px-1 text-[10px] font-semibold tabular-nums text-white">
        {displayNo}
      </span>
      <button
        type="button"
        aria-label={`Delete page ${displayNo}`}
        data-testid={`thumb-delete-${origIdx}`}
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        className="absolute bottom-1 right-1 flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-red-600 shadow hover:bg-red-600 hover:text-white"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function ThumbRail({ onDeletePage }: { onDeletePage: (displayIdx: number) => void }) {
  const railOpen = usePdfStudio((s) => s.railOpen);
  const pdfDoc = usePdfStudio((s) => s.pdfDoc);
  const pageOrder = usePdfStudio((s) => s.pageOrder);
  const currentPage = usePdfStudio((s) => s.currentPage);
  const setRailOpen = usePdfStudio((s) => s.setRailOpen);

  const [size, setSize] = useState<RailSize>("m");
  const [dims, setDims] = useState<Record<number, { w: number; h: number }>>({});
  const [visibleThumbs, setVisibleThumbs] = useState<Set<number>>(new Set());
  const [thumbObserver, setThumbObserver] = useState<IntersectionObserver | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  /* Size preference. */
  useEffect(() => {
    setSize(loadRailSize());
  }, []);

  const setRailSize = (next: RailSize) => {
    setSize(next);
    persistRailSize(next);
  };

  /* Prefetch the real page dimensions (drives each thumb's aspect ratio). */
  useEffect(() => {
    if (!pdfDoc || !railOpen) return;
    let alive = true;
    (async () => {
      const out: Record<number, { w: number; h: number }> = {};
      for (let i = 1; i <= pdfDoc.numPages; i++) {
        try {
          const page = await pdfDoc.getPage(i);
          const vp = page.getViewport({ scale: 1 });
          out[i - 1] = { w: vp.width, h: vp.height };
        } catch {
          out[i - 1] = { w: 595, h: 842 };
        }
        if (i % 10 === 0 && alive) setDims({ ...out });
      }
      if (alive) setDims(out);
    })();
    return () => {
      alive = false;
    };
  }, [pdfDoc, railOpen]);

  /* One shared lazy-render observer for every thumb. Kept in state (not a
   * ref) so the thumbs receive it via a re-render - child effects run before
   * parent effects, so a ref would still be null on the first pass. */
  useEffect(() => {
    if (!pdfDoc || !railOpen) {
      setThumbObserver(null);
      setVisibleThumbs(new Set());
      setDims({});
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    const io = new IntersectionObserver(
      (entries) => {
        setVisibleThumbs((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const orig = Number(
              (entry.target as HTMLElement).dataset.testid?.replace(/^thumb-/, "")
            );
            if (Number.isNaN(orig)) continue;
            if (entry.isIntersecting) {
              if (!next.has(orig)) {
                next.add(orig);
                changed = true;
              }
            } else if (next.has(orig)) {
              next.delete(orig);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root, rootMargin: "400px 0px 400px 0px" }
    );
    setThumbObserver(io);
    return () => {
      io.disconnect();
    };
  }, [pdfDoc, railOpen]);

  /* Keep the active page's thumb in view while the rail is open. */
  useEffect(() => {
    if (!railOpen || !pdfDoc) return;
    const el = scrollRef.current?.querySelector<HTMLElement>('[data-thumb-active="true"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [railOpen, currentPage, pdfDoc, size]);

  if (!pdfDoc || !railOpen) return null;

  const cfg = RAIL_SIZES[size];

  const goToPage = (origIdx: number) => {
    const el = document.querySelector<HTMLElement>(`[data-page-card="${origIdx}"]`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <aside
      data-testid="pages-rail"
      className={cn(
        "absolute right-2 top-16 bottom-24 z-30 flex flex-col rounded-2xl border border-zinc-200/90 bg-white/95 shadow-xl backdrop-blur-md transition-[width] duration-150",
        cfg.railClass
      )}
    >
      <div className="flex items-center justify-between gap-1 px-3 py-2">
        <span className="text-[11px] font-bold uppercase tracking-wide text-zinc-500">
          Pages
        </span>
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold tabular-nums text-zinc-700">
            {pageOrder.length}
          </span>
          <div
            className="flex items-center rounded-md border border-zinc-200 bg-zinc-100 p-0.5"
            role="group"
            aria-label="Thumbnail size"
          >
            {RAIL_SIZE_ORDER.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setRailSize(s)}
                aria-label={`${s === "s" ? "Small" : s === "m" ? "Medium" : "Large"} thumbnails`}
                className={cn(
                  "h-5 w-6 rounded text-[10px] font-bold uppercase transition-colors",
                  size === s
                    ? "bg-amber-500 text-white"
                    : "text-zinc-500 hover:bg-zinc-200 hover:text-zinc-700"
                )}
              >
                {s}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div ref={scrollRef} className="flex-1 space-y-2.5 overflow-y-auto px-2 pb-3">
        {pageOrder.map((orig, i) => (
          <Thumb
            key={orig}
            pdfDoc={pdfDoc}
            origIdx={orig}
            displayNo={i + 1}
            active={currentPage === i + 1}
            visible={visibleThumbs.has(orig)}
            dims={dims[orig]}
            thumbW={cfg.thumbW}
            observer={thumbObserver}
            onClick={() => goToPage(orig)}
            onDelete={() => onDeletePage(i)}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={() => setRailOpen(false)}
        className="border-t border-zinc-200 py-2 text-[11px] font-medium text-zinc-500 hover:text-zinc-800"
      >
        Close panel
      </button>
    </aside>
  );
}

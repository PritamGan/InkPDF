"use client";

/**
 * The scrollable pages area. Owns:
 *  - the scroll container (manual pan + native scroll wheel/trackpad)
 *  - the momentum/fling engine (long swipes glide through pages fast)
 *  - the view lock (fixed zoom, no sideways drift)
 *  - page dimension prefetch (for stable card aspect ratios)
 *  - IntersectionObserver virtualization (render pages near the viewport)
 *  - current-page tracking
 *  - pinch-zoom-around-midpoint math
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { usePdfStudio } from "@/lib/pdf-studio/store";
import { PageCard } from "./PageCard";

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;

/* Fling physics, in px per millisecond. */
const FLING_MIN_V = 0.25; // below this a release simply stops
const FLING_MAX_V = 20; // cap absurd launch speeds
const FLING_STOP_V = 0.02; // momentum is dead below this

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export function PagesViewer() {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const ioRef = useRef<IntersectionObserver | null>(null);
  const currentIoRef = useRef<IntersectionObserver | null>(null);
  const pendingAdjustRef = useRef<{ midX: number; midY: number; ratio: number } | null>(null);
  /** rAF handle of the running momentum scroll, if any. */
  const flingRafRef = useRef<number | null>(null);

  const pdfDoc = usePdfStudio((s) => s.pdfDoc);
  const pageOrder = usePdfStudio((s) => s.pageOrder);
  const zoom = usePdfStudio((s) => s.zoom);
  const pendingScrollPage = usePdfStudio((s) => s.pendingScrollPage);

  const [visiblePages, setVisiblePages] = useState<Set<number>>(new Set());
  const [dims, setDims] = useState<Record<number, { w: number; h: number }>>({});
  const [viewportSize, setViewportSize] = useState({ w: 0, h: 0 });

  /* ----- container size (drives base card width) ----- */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        setViewportSize({ w: el.clientWidth, h: el.clientHeight });
        // A size change while the view is locked re-pins the centered
        // horizontal position (orientation change, keyboard, etc.).
        if (usePdfStudio.getState().viewLocked) {
          el.scrollLeft = Math.max(0, (el.scrollWidth - el.clientWidth) / 2);
        }
      }, 120);
    });
    ro.observe(el);
    setViewportSize({ w: el.clientWidth, h: el.clientHeight });
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, []);

  /* ----- prefetch page dimensions ----- */
  useEffect(() => {
    if (!pdfDoc) return;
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
  }, [pdfDoc]);

  /* ----- restored-session scroll: jump to the page the user was on ----- */
  useEffect(() => {
    if (!pdfDoc || pendingScrollPage == null || pageOrder.length === 0) return;
    const displayNo = Math.min(Math.max(1, pendingScrollPage), pageOrder.length);
    const orig = pageOrder[displayNo - 1];
    if (orig == null) {
      usePdfStudio.getState().consumePendingScroll();
      return;
    }
    // Cards commit in this same render pass; one frame later they have
    // their real layout and can be scrolled to reliably.
    const raf = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-page-card="${orig}"]`);
      el?.scrollIntoView({ block: "start" });
      usePdfStudio.getState().consumePendingScroll();
    });
    return () => cancelAnimationFrame(raf);
  }, [pdfDoc, pendingScrollPage, pageOrder]);

  /* ----- virtualization + current page tracking ----- */
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !pdfDoc || pageOrder.length === 0) return;

    const io = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const orig = Number((entry.target as HTMLElement).dataset.pageCard);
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
      { root, rootMargin: "450px 0px 450px 0px" }
    );
    ioRef.current = io;

    const ratios = new Map<number, number>();
    const currentIo = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const orig = Number((entry.target as HTMLElement).dataset.pageCard);
          if (Number.isNaN(orig)) continue;
          ratios.set(orig, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
        let best = -1;
        let bestRatio = 0.05;
        for (const [orig, ratio] of ratios) {
          if (ratio > bestRatio) {
            bestRatio = ratio;
            best = orig;
          }
        }
        if (best >= 0) {
          const displayNo = pageOrder.indexOf(best) + 1;
          if (displayNo > 0) usePdfStudio.getState().setCurrentPage(displayNo);
        }
      },
      { root, threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] }
    );
    currentIoRef.current = currentIo;

    root.querySelectorAll<HTMLElement>("[data-page-card]").forEach((node) => {
      io.observe(node);
      currentIo.observe(node);
    });

    return () => {
      io.disconnect();
      currentIo.disconnect();
      ioRef.current = null;
      currentIoRef.current = null;
      setVisiblePages(new Set());
    };
  }, [pdfDoc, pageOrder, dims]);

  /* ----- momentum fling engine -------------------------------------
   * Finger pans are 1:1 while the pointer is down (with a turbo gain for
   * sustained fast drags - see PageCard). When the finger lifts, this
   * engine keeps the pages gliding with exponential decay so long swipes
   * race through big documents. It lives here (not in PageCard) because
   * page cards virtualize away mid-glide, but the scroll container does
   * not. Any new pointerdown or wheel tick stops it immediately. */
  const stopFling = useCallback(() => {
    if (flingRafRef.current != null) {
      cancelAnimationFrame(flingRafRef.current);
      flingRafRef.current = null;
    }
  }, []);

  const requestFling = useCallback(
    (vx: number, vy: number, pathDist: number) => {
      stopFling();
      // finger -> content: a finger moving up keeps scrolling down.
      const locked = usePdfStudio.getState().viewLocked;
      let svx = locked ? 0 : -vx;
      let svy = -vy;
      // Long swipes get extra launch speed (quick flicks are already fast).
      if (pathDist > 500) {
        const boost = 1 + Math.min(0.9, (pathDist - 500) / 2200);
        svx *= boost;
        svy *= boost;
      }
      const speed = Math.hypot(svx, svy);
      if (speed < FLING_MIN_V) return;
      if (speed > FLING_MAX_V) {
        svx *= FLING_MAX_V / speed;
        svy *= FLING_MAX_V / speed;
      }
      // Faster launches glide with less friction, so a hard flick spans
      // many pages while a gentle one settles within the next page.
      const tau = 300 + 800 * Math.min(1, Math.max(0, (Math.min(speed, FLING_MAX_V) - 1.2) / 6));
      let velX = svx;
      let velY = svy;
      let last = performance.now();
      const step = (t: number) => {
        flingRafRef.current = null;
        const el = scrollRef.current;
        if (!el) return;
        const dt = Math.min(64, Math.max(1, t - last));
        last = t;
        const dx = velX * dt;
        const dy = velY * dt;
        const beforeX = el.scrollLeft;
        const beforeY = el.scrollTop;
        el.scrollTop += dy;
        if (!usePdfStudio.getState().viewLocked) el.scrollLeft += dx;
        // Pinned at an edge: that axis is done.
        if (dy !== 0 && el.scrollTop === beforeY) velY = 0;
        if (dx !== 0 && el.scrollLeft === beforeX) velX = 0;
        const decay = Math.exp(-dt / tau);
        velX *= decay;
        velY *= decay;
        if (Math.hypot(velX, velY) < FLING_STOP_V) return;
        flingRafRef.current = requestAnimationFrame(step);
      };
      flingRafRef.current = requestAnimationFrame(step);
    },
    [stopFling]
  );

  // Any new interaction (page tap, toolbar tap, wheel) halts the glide.
  useEffect(() => {
    const stop = () => stopFling();
    window.addEventListener("pointerdown", stop, true);
    window.addEventListener("wheel", stop, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", stop, true);
      window.removeEventListener("wheel", stop, true);
    };
  }, [stopFling]);

  // Never leave a dangling rAF if the viewer unmounts mid-glide.
  useEffect(() => () => stopFling(), [stopFling]);

  /* ----- view lock: while locked the zoom stays put and the document
   * cannot drift sideways - angled swipes scroll straight up/down, and
   * the horizontal position is pinned to page-center. */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const center = () => {
      if (!usePdfStudio.getState().viewLocked) return;
      const c = Math.max(0, (el.scrollWidth - el.clientWidth) / 2);
      if (Math.abs(el.scrollLeft - c) > 0.5) el.scrollLeft = c;
    };
    el.addEventListener("scroll", center, { passive: true });
    const unsub = usePdfStudio.subscribe((s, prev) => {
      if (!s.viewLocked) return;
      if (s.zoom !== prev.zoom) {
        // Zoom commits reflow asynchronously - re-pin after layout.
        requestAnimationFrame(center);
      } else {
        center();
      }
    });
    return () => {
      el.removeEventListener("scroll", center);
      unsub();
    };
  }, []);

  /* ----- zoom helpers ----- */
  const zoomAt = useCallback((clientX: number, clientY: number, nextZoom: number) => {
    // View locked: gesture zoom (pinch / ctrl-wheel) is refused so the
    // chosen zoom level sticks. The top-bar buttons still work - they
    // re-lock at the new level on purpose.
    if (usePdfStudio.getState().viewLocked) return;
    const el = scrollRef.current;
    if (!el) return;
    const z = clamp(nextZoom, ZOOM_MIN, ZOOM_MAX);
    const rect = el.getBoundingClientRect();
    const prev = usePdfStudio.getState().zoom;
    const ratio = z / prev;
    if (ratio === 1) return;
    pendingAdjustRef.current = {
      midX: clientX - rect.left,
      midY: clientY - rect.top,
      ratio,
    };
    usePdfStudio.getState().setZoom(z);
  }, []);

  // Keep the pinch midpoint anchored after the new widths are committed.
  useLayoutEffect(() => {
    const adj = pendingAdjustRef.current;
    const el = scrollRef.current;
    if (!adj || !el) return;
    pendingAdjustRef.current = null;
    el.scrollLeft = (el.scrollLeft + adj.midX) * adj.ratio - adj.midX;
    el.scrollTop = (el.scrollTop + adj.midY) * adj.ratio - adj.midY;
  }, [zoom]);

  /* ----- wheel zoom (ctrl/trackpad pinch on desktop) ----- */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const prev = usePdfStudio.getState().zoom;
      const factor = Math.exp(-e.deltaY * 0.0022);
      zoomAt(e.clientX, e.clientY, prev * factor);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  /* ----- base card width: fit width (the PDF keeps the majority of the
         screen; the fit-page button zooms out to show a whole page) ----- */
  const maxW = Math.max(200, viewportSize.w - 24);
  const cardWidth = useCallback(() => maxW, [maxW]);

  if (!pdfDoc) return null;

  if (pageOrder.length === 0) {
    return (
      <div className="absolute inset-0 flex items-center justify-center p-8">
        <div className="max-w-sm text-center">
          <p className="text-lg font-semibold text-zinc-800">All pages were deleted</p>
          <p className="mt-2 text-sm text-zinc-500">
            Tap the undo button in the top bar to bring pages back, or close the
            document to open another one.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      data-testid="pages-scroll"
      className="absolute inset-0 overflow-auto overscroll-contain"
      style={{ WebkitOverflowScrolling: "auto" }}
    >
      <div
        className="mx-auto flex w-fit min-w-full flex-col items-center gap-3 px-3 pt-14 pb-28"
      >
        {pageOrder.map((orig, i) => {
          const d = dims[orig];
          const w = cardWidth() * zoom;
          return (
            <PageCard
              key={orig}
              origIdx={orig}
              displayNo={i + 1}
              visible={visiblePages.has(orig)}
              dims={d}
              width={w}
              scrollRef={scrollRef}
              zoomAt={zoomAt}
              requestFling={requestFling}
              stopFling={stopFling}
            />
          );
        })}
      </div>
    </div>
  );
}

"use client";

/**
 * Central state for the PDF annotator.
 *
 * Canvas pixels never live here - strokes are stored as vectors in page
 * viewport units (scale 1 == PDF points) so they survive zoom changes,
 * page re-renders and export. React state only changes on stroke *commit*,
 * not per pointer move, keeping drawing buttery smooth.
 */
import { create } from "zustand";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { resetBackgroundCache } from "./background";
import {
  COVER_OPACITY_DEFAULT,
  COVER_WIDTH_DEFAULT,
  EditToolId,
  ERASER_WIDTH_DEFAULT,
  HistoryAction,
  HL_OPACITY_DEFAULT,
  HL_WIDTH_DEFAULT,
  LASER_WIDTH_DEFAULT,
  PEN_WIDTH_DEFAULT,
  SettingsToolId,
  ShapeKind,
  SHAPE_OPACITY_DEFAULT,
  SHAPE_WIDTH_DEFAULT,
  Stroke,
  ToolId,
  ToolSettings,
  ZOOM_MAX,
  ZOOM_MIN,
} from "./types";

const STORAGE_KEY = "inkpdf.settings.v2";
const LEGACY_STORAGE_KEY = "inkpdf.settings.v1";

interface PersistedSettings {
  pen: ToolSettings;
  laser: ToolSettings;
  highlighter: ToolSettings;
  shape: ToolSettings;
  cover: ToolSettings;
  eraser: ToolSettings;
  shapeKind: ShapeKind;
  coverAuto: boolean;
}

/** Per-document annotations loaded from the on-device archive. */
export interface ArchivedDocumentState {
  pageOrder?: number[];
  strokesByPage?: Record<number, Stroke[]>;
  undoStack?: HistoryAction[];
  redoStack?: HistoryAction[];
}

function defaultPen(): ToolSettings {
  return { color: "#111827", width: PEN_WIDTH_DEFAULT, opacity: 1, recents: [] };
}

function defaultLaser(): ToolSettings {
  return { color: "#ff1f1f", width: LASER_WIDTH_DEFAULT, opacity: 1, recents: [] };
}

function defaultHighlighter(): ToolSettings {
  return {
    color: "#fde047",
    width: HL_WIDTH_DEFAULT,
    opacity: HL_OPACITY_DEFAULT,
    recents: [],
  };
}

function defaultShape(): ToolSettings {
  return {
    // Same starting color as the highlighter - visible on both light and
    // dark pages now that shapes share the highlighter palette.
    color: "#fde047",
    width: SHAPE_WIDTH_DEFAULT,
    opacity: SHAPE_OPACITY_DEFAULT,
    recents: [],
  };
}

function defaultCover(): ToolSettings {
  return {
    color: "#000000",
    width: COVER_WIDTH_DEFAULT,
    opacity: COVER_OPACITY_DEFAULT,
    recents: [],
  };
}

function defaultEraser(): ToolSettings {
  // Color/opacity are unused; keeping the shared ToolSettings shape lets the
  // eraser size ride the same persisted settings panel plumbing.
  return {
    color: "#000000",
    width: ERASER_WIDTH_DEFAULT,
    opacity: 1,
    recents: [],
  };
}


export interface PdfStudioState {
  /* ---- document ---- */
  fileName: string | null;
  pdfDoc: PDFDocumentProxy | null;
  /** Pristine copy of the original file bytes, used by the exporter. */
  originalBytes: Uint8Array | null;
  /** Content fingerprint of the open PDF; keys its per-document annotation archive. */
  documentKey: string | null;
  /** Display order of original page indices (0-based). */
  pageOrder: number[];
  strokesByPage: Record<number, Stroke[]>;
  undoStack: HistoryAction[];
  redoStack: HistoryAction[];
  saveBusy: boolean;
  /** True when annotations / page edits have changed since the last save. */
  dirty: boolean;

  /* ---- view ---- */
  zoom: number;
  currentPage: number; // 1-based display index
  railOpen: boolean;
  /** View lock: the chosen zoom level is frozen (pinch zoom disabled) and
   * panning is restricted to straight vertical scrolling, so an angled
   * swipe can never nudge the document sideways. */
  viewLocked: boolean;
  /** Set after a session restore: PagesViewer scrolls this page into view
   * once the page cards exist, then consumes it. */
  pendingScrollPage: number | null;

  /* ---- tools ---- */
  activeTool: ToolId;
  settingsOpen: boolean;
  stylusMode: boolean;
  pen: ToolSettings;
  laser: ToolSettings;
  highlighter: ToolSettings;
  shape: ToolSettings;
  cover: ToolSettings;
  eraser: ToolSettings;
  /** Which outline the shapes tool draws. */
  shapeKind: ShapeKind;
  /** Cover tool: match each page's background color automatically. */
  coverAuto: boolean;

  /* ---- actions ---- */
  openDocument: (
    fileName: string,
    pdfDoc: PDFDocumentProxy,
    originalBytes: Uint8Array,
    docKey?: string | null,
    archived?: ArchivedDocumentState | null
  ) => void;
  restoreDocument: (
    fileName: string,
    pdfDoc: PDFDocumentProxy,
    originalBytes: Uint8Array,
    pageOrder: number[],
    strokesByPage: Record<number, Stroke[]>,
    undoStack: HistoryAction[],
    redoStack: HistoryAction[],
    currentPage: number,
    zoom: number,
    docKey?: string | null
  ) => void;
  consumePendingScroll: () => void;
  closeDocument: () => void;
  addStroke: (stroke: Stroke) => void;
  /** Live (pre-commit) eraser update during a gesture - no history entry yet. */
  applyEraseLive: (page: number, strokes: Stroke[]) => void;
  /** Commits one eraser gesture as a single undoable step. */
  commitErase: (page: number, before: Stroke[], after: Stroke[]) => void;
  undo: () => void;
  redo: () => void;
  deletePage: (displayIndex: number) => void;
  setZoom: (zoom: number) => void;
  setViewLocked: (on: boolean) => void;
  setCurrentPage: (page: number) => void;
  toggleRail: () => void;
  setRailOpen: (open: boolean) => void;
  setActiveTool: (tool: ToolId) => void;
  setSettingsOpen: (open: boolean) => void;
  setStylusMode: (on: boolean) => void;
  updateTool: (tool: SettingsToolId, patch: Partial<Omit<ToolSettings, "recents">>) => void;
  selectToolColor: (tool: EditToolId, color: string) => void;
  setShapeKind: (kind: ShapeKind) => void;
  setCoverAuto: (on: boolean) => void;
  setSaveBusy: (busy: boolean) => void;
  markSaved: () => void;
  hydrateFromStorage: () => void;
}

function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

function pushRecent(recents: string[], color: string): string[] {
  const next = [color, ...recents.filter((c) => c !== color)];
  return next.slice(0, 3);
}

function sanitizeToolSettings(raw: unknown, fallback: ToolSettings): ToolSettings {
  if (!raw || typeof raw !== "object") return fallback;
  const r = raw as Partial<ToolSettings>;
  const color = typeof r.color === "string" && /^#[0-9a-fA-F]{6}$/.test(r.color) ? r.color : fallback.color;
  const width =
    typeof r.width === "number" && Number.isFinite(r.width) && r.width > 0 ? r.width : fallback.width;
  const opacity =
    typeof r.opacity === "number" && Number.isFinite(r.opacity)
      ? Math.min(1, Math.max(0.05, r.opacity))
      : fallback.opacity;
  const recents = Array.isArray(r.recents)
    ? r.recents.filter((c): c is string => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c)).slice(0, 3)
    : [];
  return { color, width, opacity, recents };
}

export const usePdfStudio = create<PdfStudioState>((set, get) => ({
  fileName: null,
  pdfDoc: null,
  originalBytes: null,
  documentKey: null,
  pageOrder: [],
  strokesByPage: {},
  undoStack: [],
  redoStack: [],
  saveBusy: false,
  dirty: false,

  zoom: 1,
  currentPage: 1,
  railOpen: false,
  viewLocked: false,
  pendingScrollPage: null,

  activeTool: "pen",
  settingsOpen: false,
  stylusMode: false,
  pen: defaultPen(),
  laser: defaultLaser(),
  highlighter: defaultHighlighter(),
  shape: defaultShape(),
  cover: defaultCover(),
  eraser: defaultEraser(),
  shapeKind: "line",
  coverAuto: true,

  openDocument: (fileName, pdfDoc, originalBytes, docKey = null, archived = null) => {
    // New document -> old page background samples are meaningless.
    resetBackgroundCache();
    const pageCount = pdfDoc.numPages;
    const fullOrder = Array.from({ length: pageCount }, (_, i) => i);

    // Restore archived page order (deleted pages) when it is valid for this PDF.
    let pageOrder = fullOrder;
    if (archived?.pageOrder && archived.pageOrder.length > 0) {
      const seen = new Set<number>();
      const valid: number[] = [];
      for (const p of archived.pageOrder) {
        if (Number.isInteger(p) && p >= 0 && p < pageCount && !seen.has(p)) {
          seen.add(p);
          valid.push(p);
        }
      }
      if (valid.length > 0) pageOrder = valid;
    }

    const strokesByPage = archived?.strokesByPage ?? {};
    const undoStack = archived?.undoStack ?? [];
    const redoStack = archived?.redoStack ?? [];
    const hasStrokes = Object.values(strokesByPage).some((list) => list.length > 0);
    const orderChanged =
      pageOrder.length !== pageCount || pageOrder.some((p, i) => p !== i);

    set({
      fileName,
      pdfDoc,
      originalBytes,
      documentKey: docKey ?? null,
      pageOrder,
      strokesByPage,
      undoStack,
      redoStack,
      // Restored annotations/page edits live only in the app until a PDF copy
      // is exported, so treat them as unsaved work for the close prompt.
      dirty: hasStrokes || orderChanged || undoStack.length > 0,
      zoom: 1,
      currentPage: 1,
      railOpen: false,
      // Open the tool panel initially so colors/thickness are discoverable.
      settingsOpen: true,
      activeTool: "pen",
    });
  },

  restoreDocument: (fileName, pdfDoc, originalBytes, pageOrder, strokesByPage, undoStack, redoStack, currentPage, zoom, docKey = null) => {
    // Returning to a previously persisted session (e.g. after the renderer
    // was killed by a rotation): background samples are recomputed lazily
    // per page render, so the cache reset is the only cleanup needed.
    resetBackgroundCache();
    set({
      fileName,
      pdfDoc,
      originalBytes,
      documentKey: docKey ?? null,
      pageOrder,
      strokesByPage,
      undoStack,
      redoStack,
      // A restored session has annotations only in IndexedDB, not in a saved
      // file - treat it as unsaved work so closing prompts to export a copy.
      dirty: Object.values(strokesByPage).some((list) => list.length > 0),
      zoom: clampZoom(zoom),
      currentPage,
      railOpen: false,
      // Mid-session resume: no settings popup, no zoom reset.
      settingsOpen: false,
      activeTool: "pen",
      pendingScrollPage: currentPage,
    });
  },

  consumePendingScroll: () => set({ pendingScrollPage: null }),

  closeDocument: () =>
    set({
      fileName: null,
      pdfDoc: null,
      originalBytes: null,
      documentKey: null,
      pageOrder: [],
      strokesByPage: {},
      undoStack: [],
      redoStack: [],
      saveBusy: false,
      dirty: false,
      railOpen: false,
      settingsOpen: false,
      pendingScrollPage: null,
    }),

  addStroke: (stroke) => {
    const { strokesByPage, undoStack } = get();
    const list = strokesByPage[stroke.page] ?? [];
    set({
      strokesByPage: { ...strokesByPage, [stroke.page]: [...list, stroke] },
      undoStack: [...undoStack, { type: "addStroke", stroke }],
      redoStack: [],
      dirty: true,
    });
  },

  applyEraseLive: (page, strokes) =>
    set((s) => ({
      // Live preview of an eraser drag: mutate only this page, no history yet
      // (the whole gesture becomes one replaceStrokes action on release).
      strokesByPage: { ...s.strokesByPage, [page]: strokes },
    })),

  commitErase: (page, before, after) =>
    set((s) => ({
      strokesByPage: { ...s.strokesByPage, [page]: after },
      undoStack: [...s.undoStack, { type: "replaceStrokes", page, before, after }],
      redoStack: [],
      dirty: true,
    })),

  undo: () => {
    const { undoStack, redoStack, strokesByPage, pageOrder } = get();
    const action = undoStack[undoStack.length - 1];
    if (!action) return;
    const nextUndo = undoStack.slice(0, -1);

    if (action.type === "addStroke") {
      const list = strokesByPage[action.stroke.page] ?? [];
      set({
        strokesByPage: {
          ...strokesByPage,
          [action.stroke.page]: list.filter((s) => s.id !== action.stroke.id),
        },
        undoStack: nextUndo,
        redoStack: [...redoStack, action],
        dirty: true,
      });
    } else if (action.type === "replaceStrokes") {
      set({
        strokesByPage: { ...strokesByPage, [action.page]: action.before },
        undoStack: nextUndo,
        redoStack: [...redoStack, action],
        dirty: true,
      });
    } else {
      const nextOrder = [...pageOrder];
      nextOrder.splice(action.position, 0, action.page);
      set({
        pageOrder: nextOrder,
        undoStack: nextUndo,
        redoStack: [...redoStack, action],
        dirty: true,
      });
    }
  },

  redo: () => {
    const { undoStack, redoStack, strokesByPage, pageOrder } = get();
    const action = redoStack[redoStack.length - 1];
    if (!action) return;
    const nextRedo = redoStack.slice(0, -1);

    if (action.type === "addStroke") {
      const list = strokesByPage[action.stroke.page] ?? [];
      set({
        strokesByPage: {
          ...strokesByPage,
          [action.stroke.page]: [...list, action.stroke],
        },
        undoStack: [...undoStack, action],
        redoStack: nextRedo,
        dirty: true,
      });
    } else if (action.type === "replaceStrokes") {
      set({
        strokesByPage: { ...strokesByPage, [action.page]: action.after },
        undoStack: [...undoStack, action],
        redoStack: nextRedo,
        dirty: true,
      });
    } else {
      const nextOrder = [...pageOrder];
      nextOrder.splice(action.position, 1);
      set({
        pageOrder: nextOrder,
        undoStack: [...undoStack, action],
        redoStack: nextRedo,
        dirty: true,
      });
    }
  },

  deletePage: (displayIndex) => {
    const { pageOrder, undoStack, redoStack } = get();
    if (displayIndex < 0 || displayIndex >= pageOrder.length) return;
    const page = pageOrder[displayIndex];
    const nextOrder = [...pageOrder];
    nextOrder.splice(displayIndex, 1);
    set({
      pageOrder: nextOrder,
      undoStack: [...undoStack, { type: "deletePage", position: displayIndex, page }],
      redoStack: [],
      currentPage: Math.min(get().currentPage, nextOrder.length || 1),
      dirty: true,
    });
  },

  setZoom: (zoom) => set({ zoom: clampZoom(zoom) }),
  setViewLocked: (on) => set({ viewLocked: on }),
  setCurrentPage: (page) => {
    if (get().currentPage !== page) set({ currentPage: page });
  },
  toggleRail: () => set((s) => ({ railOpen: !s.railOpen })),
  setRailOpen: (open) => set({ railOpen: open }),

  setActiveTool: (tool) =>
    set((s) => ({
      activeTool: tool,
      // Re-tapping the active editing tool toggles its settings panel.
      settingsOpen:
        tool === "hand" ? false : s.activeTool === tool ? !s.settingsOpen : true,
    })),

  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setStylusMode: (on) => set({ stylusMode: on }),

  updateTool: (tool, patch) =>
    set((s) => {
      const current = s[tool];
      const updated = { ...current, ...patch };
      persistSettings({
        pen: tool === "pen" ? updated : s.pen,
        laser: tool === "laser" ? updated : s.laser,
        highlighter: tool === "highlighter" ? updated : s.highlighter,
        shape: tool === "shape" ? updated : s.shape,
        cover: tool === "cover" ? updated : s.cover,
        eraser: tool === "eraser" ? updated : s.eraser,
        shapeKind: s.shapeKind,
        coverAuto: s.coverAuto,
      });
      return { [tool]: updated } as Partial<PdfStudioState>;
    }),

  selectToolColor: (tool, color) =>
    set((s) => {
      const current = s[tool];
      const updated = {
        ...current,
        color,
        recents: pushRecent(current.recents, color),
      };
      persistSettings({
        pen: tool === "pen" ? updated : s.pen,
        laser: tool === "laser" ? updated : s.laser,
        highlighter: tool === "highlighter" ? updated : s.highlighter,
        shape: tool === "shape" ? updated : s.shape,
        cover: tool === "cover" ? updated : s.cover,
        eraser: s.eraser,
        shapeKind: s.shapeKind,
        coverAuto: tool === "cover" ? false : s.coverAuto,
      });
      return {
        [tool]: updated,
        ...(tool === "cover" ? { coverAuto: false } : {}),
      } as Partial<PdfStudioState>;
    }),

  setShapeKind: (kind) =>
    set((s) => {
      persistSettings({
        pen: s.pen,
        laser: s.laser,
        highlighter: s.highlighter,
        shape: s.shape,
        cover: s.cover,
        eraser: s.eraser,
        shapeKind: kind,
        coverAuto: s.coverAuto,
      });
      return { shapeKind: kind };
    }),

  setCoverAuto: (on) =>
    set((s) => {
      persistSettings({
        pen: s.pen,
        laser: s.laser,
        highlighter: s.highlighter,
        shape: s.shape,
        cover: s.cover,
        eraser: s.eraser,
        shapeKind: s.shapeKind,
        coverAuto: on,
      });
      return { coverAuto: on };
    }),

  setSaveBusy: (busy) => set({ saveBusy: busy }),

  markSaved: () => set({ dirty: false }),

  hydrateFromStorage: () => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
        set({
          pen: sanitizeToolSettings(parsed.pen, defaultPen()),
          laser: sanitizeToolSettings(parsed.laser, defaultLaser()),
          highlighter: sanitizeToolSettings(parsed.highlighter, defaultHighlighter()),
          shape: sanitizeToolSettings(parsed.shape, defaultShape()),
          cover: sanitizeToolSettings(parsed.cover, defaultCover()),
          eraser: sanitizeToolSettings(parsed.eraser, defaultEraser()),
          shapeKind:
            parsed.shapeKind === "rect" || parsed.shapeKind === "oval"
              ? parsed.shapeKind
              : "line",
          coverAuto: typeof parsed.coverAuto === "boolean" ? parsed.coverAuto : true,
        });
      } else {
        // v1 -> v2 migration: keep colors, recents and opacity the user
        // picked, but re-apply the (new) default widths - the previously
        // stored widths were the old defaults.
        const legacyRaw = window.localStorage.getItem(LEGACY_STORAGE_KEY);
        if (legacyRaw) {
          const legacy = JSON.parse(legacyRaw) as Partial<PersistedSettings>;
          const merged = {
            pen: {
              ...sanitizeToolSettings(legacy.pen, defaultPen()),
              width: PEN_WIDTH_DEFAULT,
            },
            laser: {
              ...sanitizeToolSettings(legacy.laser, defaultLaser()),
              width: LASER_WIDTH_DEFAULT,
            },
            highlighter: {
              ...sanitizeToolSettings(legacy.highlighter, defaultHighlighter()),
              width: HL_WIDTH_DEFAULT,
            },
            shape: defaultShape(),
            cover: {
              ...sanitizeToolSettings(legacy.cover, defaultCover()),
              width: COVER_WIDTH_DEFAULT,
            },
            eraser: defaultEraser(),
            shapeKind: "line" as ShapeKind,
            coverAuto: typeof legacy.coverAuto === "boolean" ? legacy.coverAuto : true,
          };
          set(merged);
          persistSettings(merged);
        }
      }
    } catch {
      /* corrupted storage - keep defaults */
    }
  },
}));

function persistSettings(settings: PersistedSettings) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable (private mode) - settings just won't persist */
  }
}

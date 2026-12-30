"use client";

/**
 * Crash-proof session persistence + per-document annotation archive.
 *
 * Two layers live in the same IndexedDB database:
 *
 *  1. Active session (records "pdf" + "state") - the document that is open
 *     right now. Mirrored after every change so rotating an Android tablet,
 *     a renderer kill or a tab reload restores the document mid-edit.
 *
 *  2. Per-document archive (record "doc:<fingerprint>") - every document's
 *     editable annotations (strokes) and page order, keyed by a SHA-256
 *     fingerprint of the original PDF bytes. Closing a document archives its
 *     annotations instead of discarding them; reopening the same PDF loads
 *     them back as normal editable strokes (not flattened into the page).
 *     Several documents can be remembered at once because each has its own
 *     fingerprint key.
 *
 * Writes are serialized through a promise queue so an in-flight autosave can
 * never overwrite the archive/cleanup that runs when a document closes.
 * Everything is best-effort: private mode / quota errors degrade cleanly.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { loadPdfFromBytes } from "./pdfjs";
import { ArchivedDocumentState, usePdfStudio } from "./store";
import {
  EditToolId,
  HistoryAction,
  Stroke,
  StrokePoint,
  ZOOM_MAX,
  ZOOM_MIN,
} from "./types";

const DB_NAME = "inkpdf-session";
const DB_VERSION = 1;
const STORE = "kv";
const RECORD_VERSION = 1;
const DOC_KEY_PREFIX = "doc:";
/** Cap the persisted history so writes stay O(recent) not O(everything). */
const MAX_PERSISTED_HISTORY = 300;
const AUTOSAVE_DEBOUNCE_MS = 250;

interface PdfRecord {
  key: "pdf";
  v: number;
  fileName: string;
  bytes: Blob;
}

interface StateRecord {
  key: "state";
  v: number;
  /** Content fingerprint of the open document (absent in older records). */
  docKey?: string | null;
  pageOrder: number[];
  strokesByPage: Record<number, Stroke[]>;
  undoStack: HistoryAction[];
  redoStack: HistoryAction[];
  currentPage: number;
  zoom: number;
}

interface ArchiveRecord {
  key: string; // `doc:<fingerprint>`
  v: number;
  docKey: string;
  fileName: string;
  pageOrder: number[];
  strokesByPage: Record<number, Stroke[]>;
  undoStack: HistoryAction[];
  redoStack: HistoryAction[];
  updatedAt: number;
}

export interface RestoreResult {
  ok: boolean;
  fileName?: string;
  pageCount?: number;
  strokeCount?: number;
}

export interface RestoredAnnotations extends ArchivedDocumentState {
  pageOrder: number[];
  strokesByPage: Record<number, Stroke[]>;
  undoStack: HistoryAction[];
  redoStack: HistoryAction[];
  strokeCount: number;
}

/* ------------------------------------------------------------------ */
/* Tiny IndexedDB key/value helpers                                    */
/* ------------------------------------------------------------------ */

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "key" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    // A failed open must not poison future attempts.
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

async function idbPut(record: PdfRecord | StateRecord | ArchiveRecord): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function idbGet<T extends PdfRecord | StateRecord | ArchiveRecord>(key: string): Promise<T | null> {
  const db = await openDb();
  return new Promise<T | null>((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => {
      const value = req.result as T | undefined;
      resolve(value ?? null);
    };
    req.onerror = () => reject(req.error);
  });
}

async function idbDeleteKeys(keys: string[]): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const key of keys) store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/* ------------------------------------------------------------------ */
/* Document fingerprint                                                */
/* ------------------------------------------------------------------ */

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/**
 * Stable identity for a PDF: SHA-256 of its original bytes (fallback: a
 * deterministic length + dual FNV-1a hash when SubtleCrypto is unavailable).
 * The same file picked again - even renamed - produces the same key.
 */
export async function computeDocumentKey(bytes: Uint8Array): Promise<string> {
  try {
    const subtle = typeof crypto !== "undefined" ? crypto.subtle : undefined;
    if (subtle && typeof subtle.digest === "function") {
      const digest = await subtle.digest("SHA-256", bytes as unknown as BufferSource);
      return `sha256:${toHex(digest)}`;
    }
  } catch {
    /* fall through to the JS hash */
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
  }
  return `fnv:${bytes.length.toString(16)}-${h1.toString(16)}-${h2.toString(16)}`;
}

/* ------------------------------------------------------------------ */
/* Sanitizing restored data (never trust persisted JSON blindly)       */
/* ------------------------------------------------------------------ */

const TOOLS: readonly string[] = ["pen", "laser", "highlighter", "shape", "cover"];

function finite(n: unknown): number | null {
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function sanitizePoint(raw: unknown): StrokePoint | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<StrokePoint>;
  const x = finite(r.x);
  const y = finite(r.y);
  const w = finite(r.w);
  if (x == null || y == null) return null;
  return { x, y, w: w == null || w <= 0 ? 2 : w };
}

function sanitizeStroke(raw: unknown, pageCount: number): Stroke | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<Stroke>;
  if (typeof r.id !== "string" || r.id.length === 0) return null;
  if (typeof r.tool !== "string" || !TOOLS.includes(r.tool)) return null;
  if (typeof r.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(r.color)) return null;
  const page = finite(r.page);
  const width = finite(r.width);
  const opacity = finite(r.opacity);
  if (page == null || page < 0 || page >= pageCount) return null;
  if (!Array.isArray(r.points) || r.points.length === 0) return null;
  const points: StrokePoint[] = [];
  for (const p of r.points.slice(0, 20000)) {
    const sp = sanitizePoint(p);
    if (sp) points.push(sp);
  }
  if (points.length === 0) return null;
  return {
    id: r.id,
    page: Math.round(page),
    tool: r.tool as EditToolId,
    ...(r.tool === "shape"
      ? { shape: r.shape === "rect" || r.shape === "oval" ? r.shape : "line" }
      : {}),
    color: r.color,
    width: width == null || width <= 0 ? 3 : width,
    opacity: opacity == null ? 1 : Math.min(1, Math.max(0.05, opacity)),
    points,
  };
}

function sanitizeStrokeList(raw: unknown, pageCount: number): Stroke[] {
  if (!Array.isArray(raw)) return [];
  const out: Stroke[] = [];
  for (const item of raw.slice(0, 20000)) {
    const s = sanitizeStroke(item, pageCount);
    if (s) out.push(s);
  }
  return out;
}

function sanitizeHistory(raw: unknown, pageCount: number): HistoryAction[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryAction[] = [];
  for (const item of raw.slice(0, 5000)) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (a.type === "addStroke") {
      const clean = sanitizeStroke(a.stroke, pageCount);
      if (clean) out.push({ type: "addStroke", stroke: clean });
    } else if (a.type === "deletePage") {
      const position = finite(a.position);
      const page = finite(a.page);
      if (position != null && position >= 0 && page != null && page >= 0 && page < pageCount) {
        out.push({ type: "deletePage", position: Math.round(position), page: Math.round(page) });
      }
    } else if (a.type === "replaceStrokes") {
      const page = finite(a.page);
      if (page == null || page < 0 || page >= pageCount) continue;
      const before = sanitizeStrokeList(a.before, pageCount);
      const after = sanitizeStrokeList(a.after, pageCount);
      out.push({ type: "replaceStrokes", page: Math.round(page), before, after });
    }
  }
  return out;
}

function sanitizePageOrder(raw: unknown, pageCount: number): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    const p = finite(item);
    if (p == null || !Number.isInteger(p) || p < 0 || p >= pageCount) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

function sanitizeAnnotations(
  raw: {
    pageOrder?: unknown;
    strokesByPage?: unknown;
    undoStack?: unknown;
    redoStack?: unknown;
  },
  pageCount: number
): RestoredAnnotations {
  const pageOrder = sanitizePageOrder(raw.pageOrder, pageCount);
  const strokesByPage: Record<number, Stroke[]> = {};
  let strokeCount = 0;
  const rawStrokes =
    raw.strokesByPage && typeof raw.strokesByPage === "object"
      ? (raw.strokesByPage as Record<string, unknown>)
      : {};
  for (const [rawKey, rawList] of Object.entries(rawStrokes)) {
    const page = Number(rawKey);
    if (!Number.isInteger(page) || page < 0 || page >= pageCount) continue;
    if (!Array.isArray(rawList)) continue;
    const clean = sanitizeStrokeList(rawList, pageCount);
    if (clean.length > 0) {
      strokesByPage[page] = clean;
      strokeCount += clean.length;
    }
  }
  return {
    pageOrder,
    strokesByPage,
    undoStack: sanitizeHistory(raw.undoStack, pageCount),
    redoStack: sanitizeHistory(raw.redoStack, pageCount),
    strokeCount,
  };
}

/** True when an archive record has annotations or page edits worth restoring. */
export function hasRestorableAnnotations(
  archived: RestoredAnnotations | null | undefined,
  pageCount: number
): archived is RestoredAnnotations {
  if (!archived) return false;
  if (archived.strokeCount > 0) return true;
  if (archived.undoStack.length > 0 || archived.redoStack.length > 0) return true;
  if (archived.pageOrder.length !== pageCount) return true;
  for (let i = 0; i < archived.pageOrder.length; i++) {
    if (archived.pageOrder[i] !== i) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Per-document archive                                                */
/* ------------------------------------------------------------------ */

/**
 * Loads the archived (editable) annotations of a document fingerprint.
 * Returns null when this document has no archive yet.
 */
export async function loadDocumentArchive(
  docKey: string,
  pageCount: number
): Promise<RestoredAnnotations | null> {
  if (typeof window === "undefined" || !("indexedDB" in window)) return null;
  try {
    const rec = await idbGet<ArchiveRecord>(DOC_KEY_PREFIX + docKey);
    if (!rec || rec.v !== RECORD_VERSION) return null;
    const data = sanitizeAnnotations(rec, pageCount);
    if (data.pageOrder.length === 0) {
      data.pageOrder = Array.from({ length: pageCount }, (_, i) => i);
    }
    return data;
  } catch (err) {
    console.warn("[inkpdf] could not load archived annotations", err);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Restore active session                                              */
/* ------------------------------------------------------------------ */

let restoring = false;

export async function restoreLastSession(): Promise<RestoreResult> {
  if (typeof window === "undefined" || restoring) return { ok: false };
  restoring = true;
  try {
    const pdf = await idbGet<PdfRecord>("pdf");
    if (!pdf || pdf.v !== RECORD_VERSION || !(pdf.bytes instanceof Blob)) {
      return { ok: false };
    }

    const state = await idbGet<StateRecord>("state");
    if (!state || state.v !== RECORD_VERSION) return { ok: false };

    const buf = await pdf.bytes.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const { doc } = await loadPdfFromBytes(bytes);
    const pageCount = doc.numPages;

    const pageOrder = sanitizePageOrder(state.pageOrder, pageCount);
    if (pageOrder.length === 0) return { ok: false };

    const data = sanitizeAnnotations(state, pageCount);
    const currentPage = Math.min(
      Math.max(1, Math.round(finite(state.currentPage) ?? 1)),
      pageOrder.length
    );
    const zoomRaw = finite(state.zoom) ?? 1;
    const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoomRaw));

    // Older session records predate documentKey; derive it from the bytes so
    // archiving still works when this document is closed.
    let docKey: string | null = typeof state.docKey === "string" ? state.docKey : null;
    if (!docKey) {
      try {
        docKey = await computeDocumentKey(bytes);
      } catch {
        docKey = null;
      }
    }

    // The user may have opened a document while the restore was loading.
    if (usePdfStudio.getState().pdfDoc) {
      doc.destroy?.();
      return { ok: false };
    }

    usePdfStudio.getState().restoreDocument(
      pdf.fileName || "document.pdf",
      doc,
      bytes,
      pageOrder,
      data.strokesByPage,
      data.undoStack,
      data.redoStack,
      currentPage,
      zoom,
      docKey
    );

    return { ok: true, fileName: pdf.fileName, pageCount, strokeCount: data.strokeCount };
  } catch (err) {
    // A corrupt active session must never block the app from starting fresh,
    // and must never wipe the per-document archive.
    console.warn("[inkpdf] session restore failed", err);
    try {
      await idbDeleteKeys(["pdf", "state"]);
    } catch {
      /* ignore */
    }
    return { ok: false };
  } finally {
    restoring = false;
  }
}

/** Clears only the active-session records (archives are kept). */
export async function clearActiveSession(): Promise<void> {
  if (typeof window === "undefined" || !("indexedDB" in window)) return;
  lastSavedPdfDoc = null;
  try {
    await idbDeleteKeys(["pdf", "state"]);
  } catch (err) {
    console.warn("[inkpdf] could not clear the active session", err);
  }
}

/* ------------------------------------------------------------------ */
/* Autosave (active session) + archive on close                        */
/* ------------------------------------------------------------------ */

/**
 * The pristine PDF bytes only change when a different document is opened.
 * Re-writing them on every stroke is catastrophic for big files (a 27 MB
 * lecture PDF was being re-embedded into IndexedDB after every stroke).
 */
let lastSavedPdfDoc: PDFDocumentProxy | null = null;

/**
 * All writes run through this queue, in order. If a debounced autosave was
 * already scheduled when the user closes the document, it completes (or
 * skips, because the store is already closed) before the close handler
 * archives the snapshot and deletes the active session records.
 */
let writeQueue: Promise<void> = Promise.resolve();

function enqueue(task: () => Promise<void>): void {
  writeQueue = writeQueue
    .catch(() => {
      /* previous failure already logged */
    })
    .then(task)
    .catch((err) => {
      // Quota / private mode - persistence is best-effort.
      console.warn("[inkpdf] session write failed", err);
    });
}

function requestFlush(): void {
  enqueue(async () => {
    const s = usePdfStudio.getState();
    if (!s.pdfDoc || !s.originalBytes || s.pageOrder.length === 0) return;

    if (s.pdfDoc !== lastSavedPdfDoc) {
      const pdf: PdfRecord = {
        key: "pdf",
        v: RECORD_VERSION,
        fileName: s.fileName ?? "document.pdf",
        bytes: new Blob([s.originalBytes as unknown as BlobPart], { type: "application/pdf" }),
      };
      await idbPut(pdf);
      lastSavedPdfDoc = s.pdfDoc;
    }
    const state: StateRecord = {
      key: "state",
      v: RECORD_VERSION,
      docKey: s.documentKey,
      pageOrder: s.pageOrder,
      strokesByPage: s.strokesByPage,
      undoStack: s.undoStack.slice(-MAX_PERSISTED_HISTORY),
      redoStack: s.redoStack.slice(-MAX_PERSISTED_HISTORY),
      currentPage: s.currentPage,
      zoom: s.zoom,
    };
    await idbPut(state);
  });
}

interface CloseSnapshot {
  docKey: string | null;
  fileName: string;
  originalBytes: Uint8Array | null;
  pageOrder: number[];
  strokesByPage: Record<number, Stroke[]>;
  undoStack: HistoryAction[];
  redoStack: HistoryAction[];
}

/**
 * Saves the closing document's editable annotations under its content
 * fingerprint, then removes the active-session records so the next launch
 * starts on the landing screen. Other documents' archives are untouched.
 */
function archiveAndClose(snapshot: CloseSnapshot): void {
  enqueue(async () => {
    try {
      let key = snapshot.docKey;
      if (!key && snapshot.originalBytes) {
        try {
          key = await computeDocumentKey(snapshot.originalBytes);
        } catch {
          key = null;
        }
      }
      if (key && snapshot.pageOrder.length > 0) {
        const record: ArchiveRecord = {
          key: DOC_KEY_PREFIX + key,
          v: RECORD_VERSION,
          docKey: key,
          fileName: snapshot.fileName || "document.pdf",
          pageOrder: snapshot.pageOrder,
          strokesByPage: snapshot.strokesByPage,
          undoStack: snapshot.undoStack.slice(-MAX_PERSISTED_HISTORY),
          redoStack: snapshot.redoStack.slice(-MAX_PERSISTED_HISTORY),
          updatedAt: Date.now(),
        };
        await idbPut(record);
      }
    } catch (err) {
      console.warn("[inkpdf] could not archive annotations", err);
    }
    try {
      await idbDeleteKeys(["pdf", "state"]);
    } catch (err) {
      console.warn("[inkpdf] could not clear the active session", err);
    }
    lastSavedPdfDoc = null;
  });
}

/**
 * Mirrors the live session into IndexedDB. Mount once for the lifetime of
 * the app; returns the teardown function.
 */
export function startSessionAutosave(): () => void {
  if (typeof window === "undefined") return () => {};

  let timer: ReturnType<typeof setTimeout> | undefined;
  let open = false;

  const schedule = (immediate = false) => {
    clearTimeout(timer);
    if (immediate) {
      requestFlush();
      return;
    }
    timer = setTimeout(() => requestFlush(), AUTOSAVE_DEBOUNCE_MS);
  };

  const unsub = usePdfStudio.subscribe((s, prev) => {
    const docChanged = s.pdfDoc !== prev.pdfDoc;
    // Ink-level changes flush at once (crash safety); pure view changes
    // (page turns, pinch zoom) ride the debounce so a pinch storm does
    // not spam IndexedDB with large state writes.
    const inkChanged =
      docChanged ||
      s.documentKey !== prev.documentKey ||
      s.pageOrder !== prev.pageOrder ||
      s.strokesByPage !== prev.strokesByPage ||
      s.undoStack !== prev.undoStack ||
      s.redoStack !== prev.redoStack;
    const viewChanged = s.currentPage !== prev.currentPage || s.zoom !== prev.zoom;
    if (!inkChanged && !viewChanged) return;

    if (prev.pdfDoc && !s.pdfDoc) {
      // Document closed on purpose - archive its annotations, then drop the
      // active session. The document will come back editable next time the
      // same PDF is opened.
      clearTimeout(timer);
      open = false;
      archiveAndClose({
        docKey: prev.documentKey,
        fileName: prev.fileName ?? "document.pdf",
        originalBytes: prev.originalBytes,
        pageOrder: prev.pageOrder,
        strokesByPage: prev.strokesByPage,
        undoStack: prev.undoStack,
        redoStack: prev.redoStack,
      });
      return;
    }
    if (s.pdfDoc && !prev.pdfDoc) open = true;
    // Only a document switch needs an immediate write (and it is the only
    // time the big PDF blob is stored). Ink/view changes ride the debounce,
    // so a burst of strokes coalesces into one state write.
    schedule(docChanged);
  });

  const flushNow = () => {
    clearTimeout(timer);
    if (open) requestFlush();
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") flushNow();
  };

  window.addEventListener("pagehide", flushNow);
  document.addEventListener("visibilitychange", onVisibility);

  return () => {
    clearTimeout(timer);
    window.removeEventListener("pagehide", flushNow);
    document.removeEventListener("visibilitychange", onVisibility);
    unsub();
  };
}

export type { PDFDocumentProxy };

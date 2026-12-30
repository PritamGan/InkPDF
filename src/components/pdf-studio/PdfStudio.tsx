"use client";

/**
 * Top-level orchestrator for the PDF annotator: document lifecycle,
 * saving, page deletion and keyboard shortcuts.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { loadPdfFromBytes } from "@/lib/pdf-studio/pdfjs";
import { buildAnnotatedPdf } from "@/lib/pdf-studio/export";
import { detectPageBackground } from "@/lib/pdf-studio/background";
import {
  computeDocumentKey,
  hasRestorableAnnotations,
  loadDocumentArchive,
  restoreLastSession,
  startSessionAutosave,
  type RestoredAnnotations,
} from "@/lib/pdf-studio/session";
import { usePdfStudio } from "@/lib/pdf-studio/store";
import { BottomToolbar } from "./BottomToolbar";
import { Landing } from "./Landing";
import { PagesViewer } from "./PagesViewer";
import { ThumbRail } from "./ThumbRail";
import { TopBar } from "./TopBar";

export function PdfStudio() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hydrating = useRef(false);

  const pdfDoc = usePdfStudio((s) => s.pdfDoc);

  /* Restore persisted tool preferences (colors, widths, recents) and the
   * last working session (PDF + annotations) if one was saved - the latter
   * is what makes a renderer kill (e.g. a rotation crash) recoverable
   * instead of wiping the document. */
  useEffect(() => {
    if (hydrating.current) return;
    hydrating.current = true;
    usePdfStudio.getState().hydrateFromStorage();
    void (async () => {
      try {
        const res = await restoreLastSession();
        if (res.ok) {
          toast.success("Session restored", {
            description: `${res.fileName} is back with all ${res.strokeCount} annotation${
              res.strokeCount === 1 ? "" : "s"
            } - right where you left off.`,
          });
        }
      } catch (err) {
        console.warn("[inkpdf] session restore failed", err);
      }
    })();
  }, []);

  /* Mirror the live document + annotations into IndexedDB so any reload
   * or crash resumes seamlessly. */
  useEffect(() => startSessionAutosave(), []);

  /* Register the service worker (HTTPS only - skipped on localhost dev) so
   * the app can be installed to the home screen and used offline. */
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    if (window.location.protocol !== "https:") return;
    const timer = setTimeout(() => {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        /* SW is a progressive enhancement - ignore failures */
      });
    }, 1500);
    return () => clearTimeout(timer);
  }, []);

  /* ---------------------------------------------------------------- */
  /* Opening documents                                                 */
  /* ---------------------------------------------------------------- */

  /**
   * Loads PDF bytes, looks up any archived editable annotations for this
   * exact document (content fingerprint) and opens it in the studio.
   */
  const openPdfBytes = useCallback(async (fileName: string, originalBytes: Uint8Array) => {
    const { doc } = await loadPdfFromBytes(originalBytes);
    let docKey: string | null = null;
    let archived: RestoredAnnotations | null = null;
    try {
      docKey = await computeDocumentKey(originalBytes);
      archived = await loadDocumentArchive(docKey, doc.numPages);
    } catch (err) {
      console.warn("[inkpdf] archive lookup failed", err);
    }
    const restore = hasRestorableAnnotations(archived, doc.numPages) ? archived : null;
    usePdfStudio.getState().openDocument(fileName, doc, originalBytes, docKey, restore);
    toast.success("Document opened", {
      description: `${doc.numPages} page${doc.numPages === 1 ? "" : "s"} - pick the pen, laser, highlighter, shapes, eraser or cover tool below.`,
    });
    if (restore && restore.strokeCount > 0) {
      toast.success("Annotations restored", {
        description: `${restore.strokeCount} annotation${
          restore.strokeCount === 1 ? "" : "s"
        } loaded back in editable form.`,
      });
    }
  }, []);

  const openFile = useCallback(async (file: File) => {
    if (file.type && file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
      setError("That file is not a PDF. Please choose a .pdf file.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const buf = await file.arrayBuffer();
      const originalBytes = new Uint8Array(buf.slice(0));
      await openPdfBytes(file.name, originalBytes);
    } catch (err) {
      const name = (err as { name?: string })?.name ?? "";
      if (name === "PasswordException") {
        setError("This PDF is password-protected and cannot be opened.");
      } else {
        setError("Could not read this PDF. It may be damaged or unsupported.");
      }
      console.warn("[inkpdf] open failed", err);
    } finally {
      setLoading(false);
    }
  }, [openPdfBytes]);

  const openSample = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/samples/sample.pdf");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      const originalBytes = new Uint8Array(buf.slice(0));
      await openPdfBytes("sample.pdf", originalBytes);
    } catch (err) {
      setError("Could not load the sample document.");
      console.warn("[inkpdf] sample load failed", err);
    } finally {
      setLoading(false);
    }
  }, [openPdfBytes]);

  const closeDocument = useCallback(() => {
    const doc = usePdfStudio.getState().pdfDoc;
    doc?.destroy?.();
    usePdfStudio.getState().closeDocument();
  }, []);

  /* ---------------------------------------------------------------- */
  /* Page deletion                                                     */
  /* ---------------------------------------------------------------- */

  const deletePageAt = useCallback((displayIdx: number) => {
    const state = usePdfStudio.getState();
    const pageNo = displayIdx + 1;
    state.deletePage(displayIdx);
    toast(`Page ${pageNo} deleted`, {
      description: "Undo from the top bar if this was a mistake.",
      action: {
        label: "Undo",
        onClick: () => usePdfStudio.getState().undo(),
      },
    });
  }, []);

  const deleteCurrentPage = useCallback(() => {
    const state = usePdfStudio.getState();
    if (state.pageOrder.length === 0) return;
    const idx = Math.min(state.currentPage, state.pageOrder.length) - 1;
    deletePageAt(Math.max(0, idx));
  }, [deletePageAt]);

  /* ---------------------------------------------------------------- */
  /* Saving                                                            */
  /* ---------------------------------------------------------------- */

  const save = useCallback(async (): Promise<boolean> => {
    const state = usePdfStudio.getState();
    const { originalBytes, pageOrder, strokesByPage, pdfDoc, fileName } = state;
    if (!originalBytes || !pdfDoc || pageOrder.length === 0) return false;
    state.setSaveBusy(true);
    try {
      const bytes = await buildAnnotatedPdf({
        originalBytes,
        pageOrder,
        strokesByPage,
        getViewport: async (origIdx) => {
          const page = await pdfDoc.getPage(origIdx + 1);
          return page.getViewport({ scale: 1 });
        },
        // Cached from each page's on-screen render; pages that were never
        // visible get a tiny offscreen render here instead.
        getPageBackground: (origIdx) => detectPageBackground(pdfDoc, origIdx),
      });
      const blob = new Blob([bytes as unknown as BlobPart], { type: "application/pdf" });
      const outName = `${(fileName ?? "document").replace(/\.pdf$/i, "")}-annotated.pdf`;

      // Inside the InkPDF Android app the page cannot trigger downloads,
      // so the save flows through the injected native bridge instead.
      const androidBridge = (
        window as unknown as {
          InkPDFAndroid?: {
            savePdfBegin(name: string, totalChars: number): void;
            savePdfChunk(base64Part: string): void;
            savePdfEnd(): void;
          };
        }
      ).InkPDFAndroid;

      if (androidBridge) {
        let binary = "";
        const u8 = bytes;
        for (let i = 0; i < u8.length; i += 0x8000) {
          binary += String.fromCharCode(...u8.subarray(i, i + 0x8000));
        }
        const b64 = btoa(binary);
        androidBridge.savePdfBegin(outName, b64.length);
        const CHUNK = 512 * 1024;
        for (let i = 0; i < b64.length; i += CHUNK) {
          androidBridge.savePdfChunk(b64.slice(i, i + CHUNK));
        }
        androidBridge.savePdfEnd();
        toast.success("PDF saved", {
          description: `${outName} was saved to your Downloads folder.`,
        });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = outName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        toast.success("PDF saved", {
          description: `${outName} was downloaded to your device.`,
        });
      }

      // Only clear the unsaved marker when nothing was drawn while the file
      // was exporting - otherwise those newer strokes are not in this PDF.
      const after = usePdfStudio.getState();
      if (after.strokesByPage === strokesByPage && after.pageOrder === pageOrder) {
        after.markSaved();
      }
      return true;
    } catch (err) {
      console.error("[inkpdf] save failed", err);
      toast.error("Could not save the PDF", {
        description: String((err as Error)?.message ?? err),
      });
      return false;
    } finally {
      usePdfStudio.getState().setSaveBusy(false);
    }
  }, []);

  /** Save first, then close - used by the "unsaved work" close dialog. */
  const saveAndClose = useCallback(async () => {
    const ok = await save();
    // If new ink landed while the PDF was exporting it is not in that file,
    // so keep the document open rather than discarding it.
    if (ok && !usePdfStudio.getState().dirty) closeDocument();
  }, [save, closeDocument]);

  /* ---------------------------------------------------------------- */
  /* Keyboard shortcuts (desktop convenience)                         */
  /* ---------------------------------------------------------------- */

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!pdfDoc) return;
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        usePdfStudio.getState().undo();
      } else if (key === "y" || (key === "z" && e.shiftKey)) {
        e.preventDefault();
        usePdfStudio.getState().redo();
      } else if (key === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pdfDoc, save]);

  /* ---------------------------------------------------------------- */
  /* Developer inspection hook (window.__inkpdf)                       */
  /* ---------------------------------------------------------------- */

  useEffect(() => {
    (window as unknown as Record<string, unknown>).__inkpdf = {
      getState: usePdfStudio.getState,
      setState: usePdfStudio.setState,
    };
    return () => {
      delete (window as unknown as Record<string, unknown>).__inkpdf;
    };
  }, []);

  /* ---------------------------------------------------------------- */

  if (!pdfDoc) {
    return <Landing onFile={openFile} onSample={openSample} loading={loading} error={error} />;
  }

  return (
    <div
      data-testid="studio"
      className="fixed inset-0 select-none overflow-hidden bg-zinc-200/60"
    >
      <PagesViewer />
      <TopBar
        onClose={closeDocument}
        onSave={() => void save()}
        onSaveAndClose={saveAndClose}
        onDeleteCurrentPage={deleteCurrentPage}
      />
      <ThumbRail onDeletePage={deletePageAt} />
      <BottomToolbar />
    </div>
  );
}

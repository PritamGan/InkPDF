/**
 * Lazy, browser-only loader for pdf.js.
 *
 * pdf.js must never be evaluated during SSR, so every consumer imports it
 * through `getPdfJs()` which dynamically imports the ESM build on the client.
 * The worker is served as a static file from /public so it works regardless
 * of bundler asset handling.
 */
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

type PdfJsModule = typeof import("pdfjs-dist");

let modulePromise: Promise<PdfJsModule> | null = null;

export function getPdfJs(): Promise<PdfJsModule> {
  if (!modulePromise) {
    modulePromise = import("pdfjs-dist").then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      return mod;
    });
  }
  return modulePromise;
}

export type { PDFDocumentProxy, PDFPageProxy };

export interface LoadedDoc {
  doc: PDFDocumentProxy;
  pageCount: number;
}

export async function loadPdfFromBytes(bytes: Uint8Array): Promise<LoadedDoc> {
  const pdfjs = await getPdfJs();
  // pdf.js transfers the buffer to the worker, so always hand it a private copy.
  const task = pdfjs.getDocument({
    data: bytes.slice(0),
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/",
  });
  const doc = await task.promise;
  return { doc, pageCount: doc.numPages };
}

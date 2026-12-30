"use client";

/**
 * Slim floating top bar: file info, undo/redo, zoom, page operations, save.
 * It floats over the PDF so the page keeps the full screen width.
 */
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Download,
  Expand,
  FileText,
  Files,
  Loader2,
  Lock,
  LockOpen,
  Maximize2,
  PenLine,
  Redo2,
  Shrink,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useState } from "react";
import { usePdfStudio } from "@/lib/pdf-studio/store";

interface TopBarProps {
  onClose: () => void;
  onSave: () => void;
  /** Save the annotated copy, then close (used by the unsaved-work dialog). */
  onSaveAndClose: () => void | Promise<void>;
  onDeleteCurrentPage: () => void;
}

function IconButton({
  label,
  onClick,
  disabled,
  active,
  children,
  testid,
}: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  children: React.ReactNode;
  testid?: string;
}) {
  return (
    <TooltipProvider delayDuration={400}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            data-testid={testid}
            onClick={onClick}
            disabled={disabled}
            className={`h-9 w-9 rounded-lg text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900 ${
              active ? "bg-amber-100 text-amber-800 hover:bg-amber-200 hover:text-amber-900" : ""
            }`}
          >
            {children}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="text-xs">
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function TopBar({ onClose, onSave, onSaveAndClose, onDeleteCurrentPage }: TopBarProps) {
  const fileName = usePdfStudio((s) => s.fileName);
  const currentPage = usePdfStudio((s) => s.currentPage);
  const pageCount = usePdfStudio((s) => s.pageOrder.length);
  const canUndo = usePdfStudio((s) => s.undoStack.length > 0);
  const canRedo = usePdfStudio((s) => s.redoStack.length > 0);
  const dirty = usePdfStudio((s) => s.dirty);
  const [closeOpen, setCloseOpen] = useState(false);
  const zoom = usePdfStudio((s) => s.zoom);
  const railOpen = usePdfStudio((s) => s.railOpen);
  const stylusMode = usePdfStudio((s) => s.stylusMode);
  const viewLocked = usePdfStudio((s) => s.viewLocked);
  const saveBusy = usePdfStudio((s) => s.saveBusy);
  const undo = usePdfStudio((s) => s.undo);
  const redo = usePdfStudio((s) => s.redo);
  const setZoom = usePdfStudio((s) => s.setZoom);
  const setViewLocked = usePdfStudio((s) => s.setViewLocked);
  const toggleRail = usePdfStudio((s) => s.toggleRail);
  const setStylusMode = usePdfStudio((s) => s.setStylusMode);

  const zoomPct = Math.round(zoom * 100);

  /* Fullscreen toggle - hides all browser UI so only the PDF and the two
   * floating toolbars remain (same thing "Add to Home screen" does for
   * the installed PWA). */
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  };

  /** Zoom out until the current page fits entirely on screen. */
  const fitPage = () => {
    const container = document.querySelector<HTMLElement>('[data-testid="pages-scroll"]');
    if (!container) return;
    const idx = Math.min(currentPage, pageCount) - 1;
    const card = document.querySelectorAll<HTMLElement>("[data-page-card]")[idx];
    const availH = Math.max(240, container.clientHeight - 170);
    const baseW = Math.max(200, container.clientWidth - 24);
    let aspect = 0.707;
    if (card) {
      const r = card.getBoundingClientRect();
      if (r.height > 0) aspect = r.width / r.height;
    }
    setZoom((availH * aspect) / baseW);
  };

  return (
    <header className="pointer-events-none absolute inset-x-0 top-0 z-30 px-2 pt-2">
      <div className="pointer-events-auto flex h-11 items-center gap-1 rounded-xl border border-zinc-200/80 bg-white/85 px-2 shadow-lg backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-2 pl-1">
          <FileText className="h-4 w-4 shrink-0 text-amber-500" />
          <div className="flex min-w-0 flex-col leading-none">
            <span className="max-w-32 truncate text-xs font-semibold text-zinc-800 sm:max-w-48">
              {fileName}
            </span>
            <span className="mt-0.5 text-[10px] tabular-nums text-zinc-500">
              Page {Math.min(currentPage, pageCount)} / {pageCount}
            </span>
          </div>
        </div>

        <div className="mx-1 h-6 w-px shrink-0 bg-zinc-200" />

        <IconButton label="Undo (Ctrl+Z)" onClick={undo} disabled={!canUndo} testid="btn-undo">
          <Undo2 className="h-4 w-4" />
        </IconButton>
        <IconButton label="Redo (Ctrl+Y)" onClick={redo} disabled={!canRedo} testid="btn-redo">
          <Redo2 className="h-4 w-4" />
        </IconButton>

        <div className="mx-1 hidden h-6 w-px shrink-0 bg-zinc-200 sm:block" />

        <div className="hidden items-center sm:flex">
          <IconButton
            label="Zoom out"
            onClick={() => setZoom(zoom - 0.1)}
            disabled={zoom <= 0.5}
            testid="btn-zoom-out"
          >
            <ZoomOut className="h-4 w-4" />
          </IconButton>
          <button
            type="button"
            onClick={() => setZoom(1)}
            data-testid="btn-zoom-label"
            className="min-w-11 rounded-lg px-1 py-1 text-center text-xs font-medium tabular-nums text-zinc-700 hover:bg-zinc-200/70"
            title="Reset zoom to fit width"
          >
            {zoomPct}%
          </button>
          <IconButton
            label="Zoom in"
            onClick={() => setZoom(zoom + 0.1)}
            disabled={zoom >= 4}
            testid="btn-zoom-in"
          >
            <ZoomIn className="h-4 w-4" />
          </IconButton>
          <IconButton label="Fit whole page" onClick={fitPage} testid="btn-fit">
            <Maximize2 className="h-4 w-4" />
          </IconButton>
        </div>

        {/* View lock: freezes the zoom level (pinch zoom stops working) and
          * pins the page horizontally, so angled swipes scroll straight
          * up/down instead of nudging the document sideways. */}
        <IconButton
          label={
            viewLocked
              ? `View locked at ${zoomPct}% - tap to unlock`
              : `Lock view at ${zoomPct}% (fixed zoom, straight scrolling)`
          }
          onClick={() => setViewLocked(!viewLocked)}
          active={viewLocked}
          testid="btn-lock-view"
        >
          {viewLocked ? <Lock className="h-4 w-4" /> : <LockOpen className="h-4 w-4" />}
        </IconButton>

        <div className="mx-1 hidden h-6 w-px shrink-0 bg-zinc-200 sm:block" />

        <IconButton
          label={isFullscreen ? "Exit fullscreen" : "Fullscreen (hide browser UI)"}
          onClick={toggleFullscreen}
          active={isFullscreen}
          testid="btn-fullscreen"
        >
          {isFullscreen ? <Shrink className="h-4 w-4" /> : <Expand className="h-4 w-4" />}
        </IconButton>

        <IconButton
          label="Pages panel"
          onClick={toggleRail}
          active={railOpen}
          testid="btn-rail"
        >
          <Files className="h-4 w-4" />
        </IconButton>
        <IconButton
          label={stylusMode ? "Stylus mode on (palm rejection)" : "Stylus mode off"}
          onClick={() => setStylusMode(!stylusMode)}
          active={stylusMode}
          testid="btn-stylus"
        >
          <PenLine className="h-4 w-4" />
        </IconButton>

        <AlertDialog>
          <TooltipProvider delayDuration={400}>
            <Tooltip>
              <TooltipTrigger asChild>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Delete this page"
                    data-testid="btn-delete-page"
                    disabled={pageCount === 0}
                    className="h-9 w-9 rounded-lg text-zinc-600 hover:bg-red-100 hover:text-red-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </AlertDialogTrigger>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                Delete this page
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <AlertDialogContent className="max-w-sm">
            <AlertDialogHeader>
              <AlertDialogTitle>Delete page {currentPage}?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes the page from the document. You can bring it back
                with undo while this document stays open.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep page</AlertDialogCancel>
              <AlertDialogAction
                className="bg-red-600 hover:bg-red-700"
                onClick={onDeleteCurrentPage}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <div className="mx-1 h-6 w-px shrink-0 bg-zinc-200" />

        {dirty ? (
          /* Unsaved annotations: never let a stray tap next to Save throw the
           * whole session away. Offer save-and-close vs. an explicit discard. */
          <AlertDialog open={closeOpen} onOpenChange={setCloseOpen}>
            <AlertDialogTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close document (unsaved annotations)"
                data-testid="btn-close"
                className="h-9 w-9 rounded-lg text-zinc-600 hover:bg-red-100 hover:text-red-600"
              >
                <X className="h-4 w-4" />
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent className="max-w-sm">
              <AlertDialogHeader>
                <AlertDialogTitle>Close this document?</AlertDialogTitle>
                <AlertDialogDescription>
                  Your annotations are remembered in InkPDF for this document
                  and will come back editable when you reopen the same PDF.
                  Save an annotated copy to Downloads too?
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep editing</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-zinc-200 text-zinc-800 hover:bg-zinc-300"
                  onClick={onClose}
                >
                  Close without PDF
                </AlertDialogAction>
                <AlertDialogAction
                  className="bg-amber-500 text-white hover:bg-amber-600"
                  onClick={() => void onSaveAndClose()}
                >
                  Save &amp; close
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : (
          <IconButton label="Close document" onClick={onClose} testid="btn-close">
            <X className="h-4 w-4" />
          </IconButton>
        )}

        <Button
          size="sm"
          onClick={onSave}
          disabled={saveBusy || pageCount === 0}
          data-testid="btn-save"
          className="h-9 gap-1.5 rounded-lg bg-amber-500 px-3 text-xs font-semibold text-white shadow hover:bg-amber-600 disabled:opacity-50"
        >
          {saveBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          <span className="hidden sm:inline">{saveBusy ? "Saving..." : "Save"}</span>
        </Button>
      </div>
    </header>
  );
}

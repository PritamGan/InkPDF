"use client";

/**
 * Landing screen: pick a PDF from the device (file picker or drag & drop),
 * or try the bundled sample document.
 */
import { Button } from "@/components/ui/button";
import {
  Eraser,
  EyeOff,
  FileUp,
  Highlighter,
  Loader2,
  PenTool,
  Shapes,
  Sparkles,
  Zap,
} from "lucide-react";
import { useRef, useState } from "react";

interface LandingProps {
  onFile: (file: File) => void;
  onSample: () => void;
  loading: boolean;
  error: string | null;
}

export function Landing({ onFile, onSample, loading, error }: LandingProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);

  return (
    <div className="absolute inset-0 overflow-auto bg-gradient-to-b from-zinc-50 via-white to-amber-50/60">
      <div className="mx-auto flex min-h-full w-full max-w-lg flex-col items-center justify-center px-6 py-10">
        <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-zinc-900 shadow-lg">
          <Highlighter className="h-8 w-8 text-amber-400" />
        </div>

        <h1 className="text-center text-3xl font-bold tracking-tight text-zinc-900">
          InkPDF
        </h1>
        <p className="mt-2 max-w-sm text-center text-sm leading-relaxed text-zinc-500">
          Open a PDF, mark it up with the pen, laser, highlighter, shapes,
          eraser or cover tool, delete pages you do not need, and save the
          result back to your device. Annotations stay editable on this device,
          even after closing and reopening the same PDF.
        </p>

        <div
          role="button"
          tabIndex={0}
          aria-label="Open a PDF file"
          data-testid="drop-zone"
          onClick={() => inputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") inputRef.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const file = e.dataTransfer.files?.[0];
            if (file) onFile(file);
          }}
          className={`mt-8 flex w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed px-6 py-10 text-center transition-colors ${
            dragOver
              ? "border-amber-500 bg-amber-50"
              : "border-zinc-300 bg-white/70 hover:border-amber-400 hover:bg-amber-50/50"
          }`}
        >
          {loading ? (
            <Loader2 className="h-8 w-8 animate-spin text-amber-500" />
          ) : (
            <FileUp className="h-8 w-8 text-zinc-400" />
          )}
          <div>
            <p className="text-sm font-semibold text-zinc-800">
              {loading ? "Opening document..." : "Tap to choose a PDF"}
            </p>
            <p className="mt-1 text-xs text-zinc-400">
              or drag &amp; drop a file here
            </p>
          </div>
          <input
            ref={inputRef}
            type="file"
            accept="application/pdf,.pdf"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onFile(file);
              e.target.value = "";
            }}
          />
        </div>

        {error && (
          <p
            role="alert"
            data-testid="open-error"
            className="mt-4 w-full rounded-lg bg-red-50 px-4 py-3 text-center text-xs font-medium text-red-700"
          >
            {error}
          </p>
        )}

        <Button
          variant="outline"
          size="sm"
          onClick={onSample}
          disabled={loading}
          data-testid="btn-sample"
          className="mt-4 gap-2 rounded-full border-zinc-300 text-xs font-medium text-zinc-600 hover:border-amber-400 hover:bg-amber-50 hover:text-amber-800"
        >
          <Sparkles className="h-3.5 w-3.5 text-amber-500" />
          Try the sample document
        </Button>

        <div className="mt-10 grid w-full grid-cols-2 gap-3 text-left">
          {[
            {
              icon: PenTool,
              title: "Pressure pen",
              text: "Up to 48 pt thick, with stylus pressure support.",
            },
            {
              icon: Zap,
              title: "Laser pen",
              text: "Permanent glowing laser strokes, any color.",
            },
            {
              icon: Highlighter,
              title: "Highlighter",
              text: "Up to 200 pt thick - glows on dark slides.",
            },
            {
              icon: Shapes,
              title: "Shapes",
              text: "Lines, rounded rectangles and ovals - up to 200 pt with opacity.",
            },
            {
              icon: Eraser,
              title: "Eraser",
              text: "Cuts pen, laser and cover strokes - removes whole highlights and shapes.",
            },
            {
              icon: EyeOff,
              title: "Cover",
              text: "Hides text by matching the page background.",
            },
          ].map(({ icon: Icon, title, text }) => (
            <div
              key={title}
              className="rounded-xl border border-zinc-200 bg-white/80 p-3"
            >
              <Icon className="h-4 w-4 text-amber-500" />
              <p className="mt-1.5 text-xs font-semibold text-zinc-800">{title}</p>
              <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">{text}</p>
            </div>
          ))}
        </div>

        <p className="mt-8 text-center text-[11px] leading-relaxed text-zinc-400">
          Files never leave your device — everything runs locally in your
          browser. Annotations are saved per document on this device and can be
          reopened in editable form.
        </p>
      </div>
    </div>
  );
}

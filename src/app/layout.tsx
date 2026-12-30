import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/sonner";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "InkPDF - PDF Pen, Highlighter, Shapes & Eraser",
  description:
    "Open a PDF, annotate it with a pressure-sensitive pen, laser, highlighter, shapes, eraser and cover tool, delete pages and save the result — all locally in your browser. Annotations are remembered per document and stay fully editable. Built for tablets.",
  applicationName: "InkPDF",
  keywords: [
    "PDF",
    "annotation",
    "highlighter",
    "shapes",
    "eraser",
    "pen",
    "tablet",
    "offline",
    "PWA",
  ],
  manifest: "/manifest.webmanifest",
  icons: {
    icon: "/favicon.svg",
    apple: "/icons/icon-192.png",
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "InkPDF",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#f4f4f5",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground`}
      >
        {children}
        <Toaster position="top-center" offset="72px" duration={3500} />
      </body>
    </html>
  );
}

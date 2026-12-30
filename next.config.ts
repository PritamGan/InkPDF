import type { NextConfig } from "next";

/**
 * Default mode: standard Next.js app (`next build` / `next start`).
 * Set NEXT_EXPORT=1 for a fully static bundle (`out/`) that can be hosted
 * anywhere or embedded in an offline wrapper — no server required.
 */
const isExport = process.env.NEXT_EXPORT === "1";

const nextConfig: NextConfig = {
  trailingSlash: false,
  reactStrictMode: false,
  ...(isExport
    ? {
        output: "export",
        images: { unoptimized: true },
      }
    : {}),
};

export default nextConfig;

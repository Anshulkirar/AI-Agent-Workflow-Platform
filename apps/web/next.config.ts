import path from "node:path";
import type { NextConfig } from "next";

const production = process.env.NODE_ENV === "production";
// The one other origin the browser may talk to: where errors are reported, if configured.
const errorReporting = process.env.NEXT_PUBLIC_SENTRY_DSN ? ` ${new URL(process.env.NEXT_PUBLIC_SENTRY_DSN).origin}` : "";

// Everything the pages load comes from this server, including API calls (through /api).
// 'unsafe-inline': Next puts inline scripts in every page, and so does our theme script.
// Development also needs eval and a WebSocket for hot reload.
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${production ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${errorReporting}${production ? "" : " ws:"}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  // Other sites see only our origin, never a path (invite links carry a token in theirs).
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  // HTTPS only, for a year. Browsers ignore this over plain HTTP, such as a local production build.
  ...(production ? [{ key: "Strict-Transport-Security", value: "max-age=31536000" }] : []),
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Not /api/*: those responses come from the gateway with their own, stricter headers.
  headers: async () => [{ source: "/((?!api/).*)", headers: securityHeaders }],
  output: "standalone",
  // Trace files from the monorepo root so workspace packages land in the standalone bundle.
  outputFileTracingRoot: path.join(import.meta.dirname, "../../"),
  // Keep the dev-only indicator clear of the sidebar's plan card (bottom-left).
  devIndicators: { position: "bottom-right" },
};

export default nextConfig;

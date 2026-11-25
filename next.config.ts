import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    // linting should never block a deployment; run `npm run lint` locally
    ignoreDuringBuilds: true,
  },
  reactStrictMode: false,
  // keep Prisma (and its engine binaries) out of the bundle and handled by
  // output file tracing so standalone builds work on any platform
  serverExternalPackages: ["@prisma/client", "prisma"],
  // the bun mini-service is a sandbox-only fallback: a half-traced copy inside
  // standalone (missing its ../../src/lib imports) would break the spawn, so
  // keep it out of the traced output entirely
  outputFileTracingExcludes: {
    "*": ["./mini-services/**"],
  },
};

export default nextConfig;

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // keep Prisma (and its engine binaries) out of the bundle and handled by
  // output file tracing so standalone builds work on any platform
  serverExternalPackages: ["@prisma/client", "prisma"],
};

export default nextConfig;

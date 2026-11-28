import type { NextConfig } from "next";

// The on-device SLM tier (@huggingface/transformers + onnxruntime-node) is
// require()'d lazily at runtime, so Next's file tracer does not see it — the
// deployed serverless bundle failed with "Failed to load external module".
// These globs FORCE the runtime package + the linux/x64 native libraries into
// the traced bundle (deployed on Vercel); ~90 MB, well inside the 250 MB
// function limit. The local standalone postbuild copies the same libs.
const LOCAL_AI_INCLUDES = [
  "./node_modules/@huggingface/transformers/**/*",
  "./node_modules/onnxruntime-node/dist/**/*",
  "./node_modules/onnxruntime-node/package.json",
  "./node_modules/onnxruntime-node/bin/napi-v3/linux/x64/**/*",
];

const nextConfig: NextConfig = {
  output: "standalone",
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // keep Prisma (and its engine binaries) out of the bundle and handled by
  // output file tracing so standalone builds work on any platform
  serverExternalPackages: ["@prisma/client", "prisma", "@huggingface/transformers", "onnxruntime-node"],
  outputFileTracingIncludes: {
    "/api/chat": LOCAL_AI_INCLUDES,
    "/api/telegram/webhook": LOCAL_AI_INCLUDES,
    "/api/ai-status": LOCAL_AI_INCLUDES,
    "/health": LOCAL_AI_INCLUDES,
  },
};

export default nextConfig;

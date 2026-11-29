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
  // The onnxruntime native dir carries CUDA (272 MB) and TensorRT providers a
  // CPU serverless function can never use — tracing the whole dir would blow
  // the 250 MB lambda limit. Trace exactly what inference dlopens: the shared
  // library, the NAPI binding and the tiny shared-provider stub. The dir
  // prefix varies by onnxruntime version (napi-v3 → napi-v6); list both.
  "./node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime.so.1",
  "./node_modules/onnxruntime-node/bin/napi-v3/linux/x64/onnxruntime_binding.node",
  "./node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_shared.so",
  "./node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1",
  "./node_modules/onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node",
  "./node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_shared.so",
  // The AI runtime's own deps are loaded dynamically, so the tracer captures
  // only HALF of some packages (onnxruntime-common traced esm but not cjs).
  // Force the full trees in — small packages, correctness over kilobytes.
  "./node_modules/onnxruntime-common/dist/**/*",
  "./node_modules/@huggingface/jinja/**/*",
  "./node_modules/@huggingface/tokenizers/**/*",
  "./node_modules/sharp/**/*",
];

const nextConfig: NextConfig = {
  output: "standalone",
  // no ignoreBuildErrors — type safety is a CI gate, the build must fail loud
  reactStrictMode: false,
  // keep Prisma (and its engine binaries) out of the bundle and handled by
  // output file tracing so standalone builds work on any platform
  serverExternalPackages: ["@prisma/client", "prisma", "@huggingface/transformers", "onnxruntime-node"],
  // Security headers on every route (Vercel only adds HSTS by default):
  // clickjacking (frame), MIME sniffing, referrer leakage and feature abuse.
  // microphone/geolocation stay (self) — voice input and member locations
  // genuinely use them; everything else is denied.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(self), geolocation=(self), payment=(), usb=(), bluetooth=(), interest-cohort=()",
          },
          { key: "X-DNS-Prefetch-Control", value: "off" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
    ];
  },
  outputFileTracingIncludes: {
    "/api/chat": LOCAL_AI_INCLUDES,
    "/api/telegram/webhook": LOCAL_AI_INCLUDES,
    "/api/ai-status": LOCAL_AI_INCLUDES,
    "/health": LOCAL_AI_INCLUDES,
  },
};

export default nextConfig;

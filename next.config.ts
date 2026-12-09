import path from "node:path";
import type { NextConfig } from "next";

const root = path.resolve(".");

const nextConfig: NextConfig = {
  // WASM-based decoders must be loaded from node_modules at runtime, not bundled.
  serverExternalPackages: ["mpg123-decoder", "@wasm-audio-decoders/flac"],
  outputFileTracingRoot: root,
  turbopack: { root },
};

export default nextConfig;

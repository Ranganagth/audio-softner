import path from "node:path";
import type { NextConfig } from "next";

const root = path.resolve(".");

const nextConfig: NextConfig = {
  outputFileTracingRoot: root,
  turbopack: { root },
};

export default nextConfig;

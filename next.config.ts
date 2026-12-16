import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    // Let `next dev`/`next build` hand a security upgrade straight to the agent
    // when an advisory lands, instead of only printing a warning.
    agentUpgrade: "security",
  },
};

export default nextConfig;

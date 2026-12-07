import type { NextConfig } from 'next';

// Static export: the app runs entirely in the browser, so `next build` writes
// plain HTML/JS/CSS to ./out that any static host (e.g. GitHub Pages) can serve.
// Set BASE_PATH when it is served from a sub-path, e.g. BASE_PATH=/Clipboard.
const basePath: string = process.env.BASE_PATH || '';

const nextConfig: NextConfig = {
  output: 'export',
  basePath,
  trailingSlash: true,
  images: { unoptimized: true },
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
  // Let `next build` interrupt for published SECURITY advisories only, which is
  // how 16.4.3 came to be upgraded to 16.5.1. Without it set, the same build
  // can stop for ordinary version news, and a deploy script reads any non-zero
  // exit as a failed build.
  experimental: { agentUpgrade: 'security' },
};

export default nextConfig;

/** @type {import('next').NextConfig} */
const config = {
  output: "export",           // Cloudflare Pages: static SPA
  images: { unoptimized: true },
  transpilePackages: ["@autoflow/core"],
};
export default config;

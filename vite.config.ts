import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.OPENREV_API || "http://localhost:3000";

export default defineConfig({
  root: "src/dashboard",
  publicDir: "public",
  // Relative asset URLs: the server writes a <base href> for the path OpenRev is served under, which can differ per
  // request (src/server/lib/base-path.ts), so nothing about the path is fixed at build time.
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../../dist/public",
    emptyOutDir: true,
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": api,
      "/js": api,
      "/mcp": api,
      "/.well-known": api,
    },
  },
});

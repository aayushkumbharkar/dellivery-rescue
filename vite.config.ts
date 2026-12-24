import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist/web", emptyOutDir: true },
  // `npm run dev:web` serves the UI on 5173 and proxies the API to `wrangler dev` (8787).
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8787" } },
});

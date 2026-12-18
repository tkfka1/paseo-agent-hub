import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist-web", emptyOutDir: true },
  // Keep the object proxy without changeOrigin: it preserves the browser's Host (localhost:5173),
  // which the server's same-origin API/WebSocket Origin check requires. A string target or
  // changeOrigin: true rewrites Host to 127.0.0.1:7070 and causes 403 bad_origin.
  server: { port: 5173, proxy: { "/api": { target: "http://127.0.0.1:7070", ws: true } } },
});

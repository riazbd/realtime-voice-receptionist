import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteStaticCopy } from "vite-plugin-static-copy";
import path from "node:path";

const nm = (p: string) => path.resolve(process.cwd(), "node_modules", p).replace(/\\/g, "/");

/**
 * The voice-activity model and its WebAssembly runtime are self-hosted (no CDN),
 * so the demo works offline. The plugin serves them in dev and copies them into
 * dist/web on build.
 */
export default defineConfig({
  root: "src/client",
  publicDir: "public",
  plugins: [
    react(),
    viteStaticCopy({
      targets: [
        { src: nm("@ricky0123/vad-web/dist/vad.worklet.bundle.min.js"), dest: "vad", rename: { stripBase: true } },
        { src: nm("@ricky0123/vad-web/dist/silero_vad_v5.onnx"), dest: "vad", rename: { stripBase: true } },
        // The only ONNX Runtime build the VAD loads (WebAssembly, SIMD + threads).
        { src: nm("onnxruntime-web/dist/ort-wasm-simd-threaded.{mjs,wasm}"), dest: "vad", rename: { stripBase: true } },
      ],
    }),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/ws": { target: "ws://127.0.0.1:8787", ws: true },
      "/api": { target: "http://127.0.0.1:8787" },
      "/twilio": { target: "http://127.0.0.1:8787" },
    },
  },
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
    sourcemap: true,
  },
});

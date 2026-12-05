import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import path from "node:path";

const nm = (p: string) => path.resolve(process.cwd(), "node_modules", p).replace(/\\/g, "/");

/**
 * VAD assets are self-hosted (no CDN) so the demo works offline and stays $0.
 * The plugin serves them in dev and copies them into dist/web on build.
 */
export default defineConfig({
  root: "src/client",
  publicDir: "public",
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
    rollupOptions: {
      input: {
        phone: "src/client/index.html",
        dashboard: "src/client/dashboard.html",
      },
    },
  },
  plugins: [
    viteStaticCopy({
      targets: [
        { src: nm("@ricky0123/vad-web/dist/vad.worklet.bundle.min.js"), dest: "vad" },
        { src: nm("@ricky0123/vad-web/dist/silero_vad_v5.onnx"), dest: "vad" },
        { src: nm("@ricky0123/vad-web/dist/silero_vad_v6.onnx"), dest: "vad" },
        { src: nm("@ricky0123/vad-web/dist/silero_vad_legacy.onnx"), dest: "vad" },
        { src: nm("onnxruntime-web/dist/*.wasm"), dest: "vad" },
        { src: nm("onnxruntime-web/dist/*.mjs"), dest: "vad" },
      ],
    }),
  ],
});

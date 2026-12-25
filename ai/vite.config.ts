import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  // Pre-bundle both routes together. Discovering the JSX runtime on the first
  // visit to Duel lab would force Vite to reload an in-progress simulation.
  optimizeDeps: { include: ["@mediapipe/tasks-vision", "react", "react-dom/client", "react/jsx-dev-runtime"] },
  build: {
    rollupOptions: {
      input: {
        train: fileURLToPath(new URL("./index.html", import.meta.url)),
        duel: fileURLToPath(new URL("./duel.html", import.meta.url)),
        rooms: fileURLToPath(new URL("./rooms.html", import.meta.url)),
      },
    },
  },
  server: { port: 5173, host: "127.0.0.1", strictPort: true },
  preview: { host: "127.0.0.1", strictPort: true },
});

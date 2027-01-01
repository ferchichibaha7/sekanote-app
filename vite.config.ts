import { defineConfig } from "vite";

// The version the anonymous count reports (src/api.ts).
process.env.VITE_APP_VERSION ??= process.env.npm_package_version;

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: { target: "es2021", chunkSizeWarningLimit: 4000, sourcemap: false },
});

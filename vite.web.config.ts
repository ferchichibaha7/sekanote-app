// Second build target: sekanote as a plain web app / PWA (`npm run build:web` → dist-web/).
import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const ICONS: [string, string][] = [
  ["icons/icon-256.png", "src-tauri/icons/128x128@2x.png"],
  ["icons/icon-512.png", "src-tauri/icons/icon.png"],
  ["icons/maskable-512.png", "src-tauri/icons/maskable.png"],
];

/** Ship the desktop app icons and add PWA meta tags to index.html (web build only). */
function webShell(): Plugin {
  return {
    name: "sekanote-web-shell",
    generateBundle() {
      for (const [fileName, src] of ICONS) this.emitFile({ type: "asset", fileName, source: readFileSync(src) });
    },
    transformIndexHtml: () => [
      { tag: "meta", attrs: { name: "theme-color", content: "#0F0F0E" }, injectTo: "head" },
      { tag: "meta", attrs: { name: "description", content: "sekanote: calm Markdown notes that sync through your own Google Drive." }, injectTo: "head" },
      { tag: "meta", attrs: { name: "mobile-web-app-capable", content: "yes" }, injectTo: "head" },
      { tag: "link", attrs: { rel: "apple-touch-icon", href: "icons/icon-256.png" }, injectTo: "head" },
    ],
  };
}

// The version the anonymous count reports (src/api.ts).
process.env.VITE_APP_VERSION ??= process.env.npm_package_version;

export default defineConfig({
  base: "./",
  clearScreen: false,
  server: { port: 1430, watch: { ignored: ["**/src-tauri/**"] } },
  preview: { port: 4173 },
  build: { outDir: "dist-web", emptyOutDir: true, target: "es2021", chunkSizeWarningLimit: 4000, sourcemap: false },
  plugins: [
    webShell(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: "auto",
      manifest: {
        name: "sekanote",
        short_name: "sekanote",
        description: "Calm Markdown notes that sync through your own Google Drive.",
        start_url: "./",
        scope: "./",
        display: "standalone",
        background_color: "#0F0F0E",
        theme_color: "#0F0F0E",
        icons: [
          { src: "icons/icon-256.png", sizes: "256x256", type: "image/png" },
          { src: "icons/icon-512.png", sizes: "512x512", type: "image/png" },
          { src: "icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // Precache the app shell plus the small lazy chunks a note may need offline (KaTeX,
        // highlight.js, graph); Mermaid / Chart.js chunks are cached on first use.
        globPatterns: [
          "index.html",
          "assets/index-*.{js,css}",
          "assets/{katex,katex-lazy,common,graph}-*.{js,css}",
          "assets/geist*.woff2",
          "icons/*.png",
          "*.webmanifest",
        ],
        runtimeCaching: [
          {
            urlPattern: ({ sameOrigin, url }) => sameOrigin && url.pathname.includes("/assets/"),
            handler: "CacheFirst",
            options: { cacheName: "sekanote-assets", expiration: { maxEntries: 3000 } },
          },
        ],
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
        navigateFallback: "index.html",
        // Never cache sign-in, or Drive traffic.
        navigateFallbackDenylist: [/^\/__/, /^\/api\//],
      },
    }),
  ],
});

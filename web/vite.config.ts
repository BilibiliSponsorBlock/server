import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";
import { execFileSync } from "node:child_process";

function localCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
}

const commit = process.env.GIT_COMMIT || localCommit();

export default defineConfig({
  define: {
    __SERVER_BUILD__: JSON.stringify({ commit, version: process.env.RELEASE_TAG || commit }),
  },
  plugins: [react(), tailwindcss(), {
    name: "admin-pages",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (/^\/admin(?:\/(?:videos|users|nodes|statistics|sessions))?\/?(?:\?|$)/.test(req.url ?? "")) {
          req.url = "/admin/index.html";
        }
        next();
      });
    },
  }],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: process.env.WEB_API_PROXY || "http://127.0.0.1:9876", changeOrigin: true },
      "/admin/api/": { target: process.env.WEB_API_PROXY || "http://127.0.0.1:9876", changeOrigin: false },
    },
  },
  build: { sourcemap: false },
});

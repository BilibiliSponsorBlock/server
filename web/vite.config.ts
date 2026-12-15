import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  plugins: [react(), tailwindcss(), {
    name: "admin-pages",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (/^\/admin(?:\/(?:videos|users|nodes))?\/?(?:\?|$)/.test(req.url ?? "")) {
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

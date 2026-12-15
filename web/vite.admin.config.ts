import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Keep the entire admin application, including its assets, under /admin/.
export default defineConfig({
  root: "admin",
  base: "/admin/",
  publicDir: false,
  plugins: [react()],
  build: { outDir: "../dist/admin", emptyOutDir: true, sourcemap: false },
});

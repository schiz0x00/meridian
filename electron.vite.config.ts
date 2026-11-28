import { resolve } from "node:path";
import { externalizeDepsPlugin } from "electron-vite";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";

const sharedAlias = { "@shared": resolve(__dirname, "src/shared") };

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: {
      outDir: "out/main",
      rollupOptions: { input: resolve(__dirname, "src/main/index.ts") },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: {
      outDir: "out/preload",
      rollupOptions: { input: resolve(__dirname, "src/preload/index.ts") },
    },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    plugins: [react()],
    resolve: {
      alias: {
        "@shared": resolve(__dirname, "src/shared"),
        "@renderer": resolve(__dirname, "src/renderer/src"),
      },
    },
    build: {
      outDir: "out/renderer",
      rollupOptions: { input: resolve(__dirname, "src/renderer/index.html") },
    },
  },
});

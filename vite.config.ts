import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  optimizeDeps: { entries: ["index.html", "src/remote/index.html"] },
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  test: {
    environment: "jsdom",
    exclude: ["output/**", "**/node_modules/**", "dist/**", "src-tauri/**", "providers/**"],
    setupFiles: ["./src/test/setup.ts"],
    css: true,
    server: {
      deps: {
        // @material/material-color-utilities@0.4.0 ships an extensionless relative import
        // (`./dynamic_color`) in color_spec_2025.js; inline it through Vite's resolver in Vitest.
        inline: ["@material/material-color-utilities"],
      },
    },
    reporters: process.env.MUSIC_LAB_VITEST_JSON
      ? ["default", ["json", { outputFile: process.env.MUSIC_LAB_VITEST_JSON }]]
      : undefined,
    testTimeout: 15_000,
    restoreMocks: true,
  },
});

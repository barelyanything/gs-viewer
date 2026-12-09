import { defineConfig } from "vite";

// Relative base so the built site works under any GitHub Pages subpath
// (https://<user>.github.io/<repo>/) as well as from a local server.
export default defineConfig({
  base: "./",
});

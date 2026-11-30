import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Production-only CSP (the dev server needs inline scripts for React Fast Refresh).
const csp: Plugin = {
  name: "pos-csp",
  apply: "build",
  transformIndexHtml(html) {
    const policy =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src *; frame-src 'self'; object-src 'none'; base-uri 'self'";
    return html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
  },
};

// One renderer for both targets. `base: "./"` makes the build load from file:// in Electron
// and from wherever the web build is hosted with the server.
export default defineConfig({
  base: "./",
  plugins: [react(), csp],
  server: { port: 5173, strictPort: true },
  preview: { port: 5173, strictPort: true },
  build: {
    target: "es2020",
    sourcemap: true,
    emptyOutDir: true,
  },
});

import path from "node:path"
import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig } from "electron-vite"
import { coreProcessPlugin } from "./coreBundle"
import { DEVELOPMENT_POLICY_PLUGIN } from "./developmentPolicy"

const RENDERER = fileURLToPath(new URL("./src/renderer", import.meta.url))
const SHARED = fileURLToPath(new URL("./src/shared", import.meta.url))

// electron-vite's conventions supply the rest: the entries under src/, the output under out/, and which imports stay external.
export default defineConfig({
  main: { plugins: [coreProcessPlugin()], resolve: { alias: { "@shared": SHARED } } },
  preload: { resolve: { alias: { "@shared": SHARED } } },
  renderer: {
    plugins: [react(), DEVELOPMENT_POLICY_PLUGIN],
    server: { port: 5175, strictPort: true },
    resolve: { alias: { "@": RENDERER, "@shared": SHARED } },
    // Two pages: the one every window on screen shows, and the one that captures audio in a window never shown.
    build: { rolldownOptions: { input: { index: path.join(RENDERER, "index.html"), capture: path.join(RENDERER, "capture.html") } } }
  }
})

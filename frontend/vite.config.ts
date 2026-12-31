import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { alphaTab } from '@coderline/alphatab-vite'
import { fileURLToPath, URL } from 'node:url'
import { readFileSync } from 'node:fs'

// Version unique : celle du package.json racine (utilisé par electron-builder)
const APP_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
).version

const DEV_PORT = 5173

export default defineConfig({
  // Police et sons importés via ?url dans TabPlayer : rien à copier dans public/
  plugins: [react(), alphaTab({ assetOutputDir: false })],
  define: { __APP_VERSION__: JSON.stringify(APP_VERSION) },
  // Chemins relatifs : le build est servi par Electron depuis app://stemcut/
  base: './',
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    host: '127.0.0.1',
    port: DEV_PORT,
    strictPort: true,
    // Mode navigateur (hors Electron) : /api/* → backend FastAPI
    proxy: { '/api': 'http://127.0.0.1:8000' },
  },
  preview: {
    host: '127.0.0.1',
    port: 3000,
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:8000' },
  },
  build: { outDir: 'dist', emptyOutDir: true },
})

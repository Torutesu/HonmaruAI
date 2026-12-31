import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import { join } from 'node:path'
import type {Plugin} from 'vite'

// What every client shares (docs/architecture/discord-model-platform-plan.md §11).
const shared = (name: string) => fileURLToPath(new URL(`../packages/${name}/src`, import.meta.url))
const e2eFixtures = process.env.E2E_FIXTURES === '1'

// PDF fonts and character maps are served by this app, never a public CDN.
function pdfAssets():Plugin {
  // Vitest also loads this config. Only read bytes for a dev request or a build.
  const assets = new Map<string, () => Buffer>()
  function register(name: string, url: URL) {
    let bytes: Buffer | undefined
    assets.set(name, () => bytes ??= readFileSync(url))
  }
  register('LICENSE', new URL('./node_modules/pdfjs-dist/LICENSE', import.meta.url))
  for(const folder of ['cmaps','standard_fonts']){
    const base=new URL(`./node_modules/pdfjs-dist/${folder}/`,import.meta.url)
    for(const name of readdirSync(base))
      register(`${folder}/${name}`, new URL(name, base))
  }
  return {name:'pdf-preview-assets',
    configureServer(server){server.middlewares.use('/pdfjs/',(req,res,next)=>{
      const bytes=assets.get((req.url||'').split('?')[0].replace(/^\//,''))?.()
      if(!bytes)return next()
      res.setHeader('Content-Type','application/octet-stream');res.end(bytes)
    })},
    generateBundle() {
      assets.forEach((read, name) => {
        this.emitFile({ type: 'asset', fileName: `pdfjs/${name}`, source: read() })
      })
    },
  }
}

// The legacy worker may have cached only a room URL. Give its successor
// the exact public HTML for this build even when the root is unreachable.
function pinPublicIndex(): Plugin {
  return {
    name: 'pin-public-index',
    writeBundle({ dir }) {
      if (!dir) return
      const path = join(dir, 'sw.js')
      const worker = readFileSync(path, 'utf8')
      const html = readFileSync(join(dir, 'index.html'), 'utf8')
      const marker = "'__PUBLIC_INDEX_HTML__'"
      if (!worker.includes(marker)) throw new Error('Missing service worker index marker')
      writeFileSync(path, worker.replace(marker, () => JSON.stringify(html)))
    },
  }
}

export default defineConfig({
  plugins: [react(),pdfAssets(),pinPublicIndex()],
  resolve: {
    alias: { '@honmaru/core': shared('core'), '@honmaru/protocol': shared('protocol') },
  },
  server: { port: 3000, fs: { allow: ['..'] } },
  // The browser loads fixtures from this same origin. Preview CORS would
  // mark every static document as varying by Origin.
  ...(e2eFixtures ? { preview: { cors: false } } : {}),
  build: {
    // The chunk warning is about a single-page app whose whole code is one
    // route; splitting it would add a request and save nothing.
    chunkSizeWarningLimit: 600,
    // The real-component focus fixture is built only for the local E2E run.
    ...(e2eFixtures ? { rollupOptions: { input: {
      app: fileURLToPath(new URL('./index.html', import.meta.url)),
      rowMenuFocus: fileURLToPath(new URL('./e2e/row-menu-focus.html', import.meta.url)),
    } } } : {}),
  },
})

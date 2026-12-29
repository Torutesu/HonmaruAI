import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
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

// Keep deferred files off the initial network path. Older workers that lost
// their last complete shell can fetch one verified copy during migration.
function offlineWorkspace(): Plugin {
  return {
    name: 'offline-workspace',
    apply: 'build',
    enforce: 'post',
    // Vite finalizes dynamic import URLs after generateBundle. Archive
    // the actual emitted bytes so an offline chunk resolves identically.
    writeBundle(options) {
      if (!options.dir) throw new Error('Missing app output directory')
      const index = join(options.dir, 'index.html')
      const html = readFileSync(index, 'utf8')
      const paths = html.match(/<meta name="offline-workspace" content="([^"]+)"/)?.[1].split(' ')
      if (!paths) throw new Error('Missing workspace dependencies')
      const files: Record<string, string> = {}
      for (const path of paths) {
        if (html.includes('src="' + path + '"') || html.includes('href="' + path + '"')) continue
        if (!/^\/assets\/[\w.-]+-[\w-]+\.(?:js|css)$/.test(path)) throw new Error('Unexpected workspace path')
        files[path] = readFileSync(join(options.dir, path.slice(1)), 'utf8')
      }
      const source = JSON.stringify(files)
      const hash = createHash('sha256').update(source).digest('hex')
      writeFileSync(join(options.dir, `assets/offline-${hash}.json`), source)
      writeFileSync(index, html.replace('</head>', `<meta name="offline-recovery" content="${hash}"></head>`))
    },
    transformIndexHtml: {
      order: 'post',
      handler(_, { bundle, path }) {
        if (!bundle || path !== '/index.html') return
        const files = new Set<string>()
        function visit(name: string) {
          const chunk = bundle?.[name]
          if (!chunk || chunk.type !== 'chunk' || files.has(name)) return
          files.add(name)
          chunk.viteMetadata?.importedCss.forEach(file => files.add(file))
          chunk.imports.forEach(visit)
        }
        const dashboard = Object.values(bundle).find(chunk =>
          chunk.type === 'chunk' && chunk.facadeModuleId?.endsWith('/components/Dashboard.tsx'))
        if (!dashboard) throw new Error('Missing offline Dashboard entry')
        visit(dashboard.fileName)
        const content = Array.from(files, file => '/' + file).join(' ')
        return [{ tag: 'meta', attrs: { name: 'offline-workspace', content } }]
      },
    },
  }
}

export default defineConfig({
  plugins: [react(),pdfAssets(),offlineWorkspace()],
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

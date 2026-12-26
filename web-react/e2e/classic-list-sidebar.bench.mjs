// Run with pnpm exec node e2e/classic-list-sidebar.bench.mjs [source checkout] from web-react.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React from 'react'
import react from '@vitejs/plugin-react'
import { chromium } from 'playwright'
import { build } from 'vite'

const here = dirname(fileURLToPath(import.meta.url))
const web = resolve(here, '..')
const repo = resolve(process.argv[2] ?? join(web, '..'))
const output = await mkdtemp(join(tmpdir(), 'classic-list-sidebar-'))
let browser
try {
  await build({
    root: web,
    configFile: false,
    envFile: false,
    mode: 'production',
    logLevel: 'error',
    plugins: [react()],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: {
      dedupe: ['react', 'react-dom', 'fast-json-patch', 'pdfjs-dist'],
      alias: {
        '@bench-source': join(repo, 'web-react/src'),
        '@honmaru/core': join(repo, 'packages/core/src'),
        '@honmaru/protocol': join(repo, 'packages/protocol/src'),
      },
    },
    build: {
      outDir: output,
      lib: {
        entry: join(here, 'classic-list-sidebar.fixture.tsx'),
        formats: ['iife'],
        name: 'SidebarFixture',
        fileName: () => 'fixture.js',
        cssFileName: 'fixture',
      },
    },
  })
  const fixture = join(output, 'index.html')
  await writeFile(fixture, `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="connect-src 'none'">
    <link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>`)
  browser = await chromium.launch({ executablePath: process.env.CHROME })
  console.log(JSON.stringify({ react: React.version, chromium: browser.version() }))

  for (const rate of [1, 4]) {
    for (const members of [25, 2500, 5000]) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, locale: 'en-US' })
      await page.route('http{,s}://**', (route) => route.abort())
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate })
      await page.goto(`${pathToFileURL(fixture)}?members=${members}`)
      await page.waitForFunction((expected) => (
        document.querySelectorAll('li[data-view^="dm:"]').length === expected &&
        document.querySelectorAll('article.slk-msg[id^="msg-"]').length === 30
      ), members).catch((error) => {
        throw new Error(errors.join('\n') || `Expected ${members} DM rows and 30 messages`, { cause: error })
      })
      const times = await page.evaluate(async () => {
        const input = document.querySelector('textarea.slk-input')
        const send = document.querySelector('button.slk-send[type="submit"]')
        const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        const frame = () => new Promise((done) => requestAnimationFrame(done))
        input.focus()
        const samples = []
        for (let i = 0; i < 26; i++) {
          await frame()
          await frame()
          const value = i % 2 === 0 ? 'Typing in the room' : ''
          const start = performance.now()
          setValue.call(input, value)
          input.dispatchEvent(new InputEvent('input', { data: value, inputType: 'insertText', bubbles: true }))
          void document.body.offsetHeight
          const elapsed = performance.now() - start
          if (send.disabled !== !value) throw new Error('React did not update the composer')
          if (i >= 5) samples.push(elapsed)
        }
        return samples.sort((a, b) => a - b)
      })
      if (errors.length) throw new Error(errors.join('\n'))
      const percentile = (fraction) => Number(times[Math.ceil(fraction * times.length) - 1].toFixed(1))
      console.log(JSON.stringify({ members, rate, samples: times.length, p50: percentile(0.5), p95: percentile(0.95) }))
      await page.close()
    }
  }
} finally {
  await browser?.close()
  await rm(output, { recursive: true, force: true })
}

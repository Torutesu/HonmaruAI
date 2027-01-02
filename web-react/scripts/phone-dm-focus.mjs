// Run from web-react with pnpm exec node scripts/phone-dm-focus.mjs.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const rows = Array.from({ length: 500 }, (_, i) => `<li><button class="cl-dm">Person ${i}</button></li>`)
  await page.setContent(`<div class="screen"><div class="classic slk"><div class="cl-dms">
    <ul>${rows.join('')}</ul></div></div></div>`)
  for (const path of ['src/theme.css', 'src/components/ClassicList.css']) await page.addStyleTag({ path })
  await page.keyboard.press('Tab')
  const result = await page.evaluate(() => {
    const row = document.querySelector('.cl-dm')
    const style = getComputedStyle(row)
    return {
      keyboardFocus: row.matches(':focus-visible'),
      outline: style.outlineStyle,
      outside: parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth),
      deferred: [...document.querySelectorAll('.cl-dm')].filter(li => !li.checkVisibility({ contentVisibilityAuto: true })).length,
    }
  })
  console.log(result)
  assert.ok(result.keyboardFocus && result.outline === 'solid' && result.outside <= 0)
  assert.ok(result.deferred > 0)
} finally {
  await browser.close()
}

/**
 * Browser tests of the web app: what only shows when someone clicks through it (dialogs, menus,
 * going between pages, PDF zoom). They drive the Chrome installed on this computer against a
 * running InkTrace:
 *
 *   npm start            # or however the server is running
 *   npm run test:e2e
 *
 * Each run signs up a throwaway account and makes three sample projects on that server, so it needs
 * open sign-up and TeX set up. Point it at a development server, not one people use.
 *
 *   INKTRACE_E2E_URL      server to test (default http://127.0.0.1:8787)
 *   INKTRACE_E2E_BROWSER  chrome | msedge | chromium (default chrome)
 *   INKTRACE_E2E_HEADED   1 to watch it run
 */
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'

const BASE = (process.env.INKTRACE_E2E_URL ?? 'http://127.0.0.1:8787').replace(/\/+$/, '')
const AUTH_KEY = 'inktrace.auth' // where apps/web/src/api.ts keeps the session

const results = []
const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail: String(detail) })

const post = async (path, body, token) => {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(`${path}: ${r.status} ${j?.error ?? ''}`)
  return j
}

const acct = await post('/v1/auth/register', { name: 'E2E Tester', login: 'e2e' + randomBytes(4).toString('hex'), password: 'T9' + randomBytes(9).toString('hex') })
for (let i = 0; i < 3; i++) await post('/v1/projects', { template: 'sample', title: 'e2e project ' + i }, acct.token)

const channel = process.env.INKTRACE_E2E_BROWSER ?? 'chrome'
const browser = await chromium.launch({ ...(channel === 'chromium' ? {} : { channel }), headless: process.env.INKTRACE_E2E_HEADED !== '1' })
const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } })
await ctx.addInitScript(([k, v]) => localStorage.setItem(k, v), [AUTH_KEY, JSON.stringify({ token: acct.token, user: acct.user })])
const page = await ctx.newPage()

let step = 'start'
const errors = []
page.on('pageerror', (e) => errors.push(`${step}: ${String(e.stack).split('\n').slice(0, 2).join(' @ ')}`))

const dialogs = () => page.locator('.scrim').count()
const rows = () => page.locator('table.projects a.title').count()
const toProjects = async () => {
  await page.locator('[data-go="/"]').first().click()
  await page.waitForSelector('table.projects a.title')
}
const openFirst = async () => {
  await page.locator('table.projects a.title').first().click()
  await page.waitForSelector('#editor .cm-content', { timeout: 20_000 })
}
const openRowMenu = async () => {
  await page.locator('[data-more]').first().click()
  return page.locator('.row-menu').first().isVisible()
}

try {
  await page.goto(BASE + '/')
  await page.waitForSelector('table.projects a.title')
  check('three projects listed', (await rows()) === 3, 'rows=' + (await rows()))

  step = 'delete a project'
  // open the editor and come back, twice: a page that leaves listeners behind answers one click several times
  for (let i = 0; i < 2; i++) {
    await openFirst()
    await toProjects()
  }
  check('row menu opens after coming back to the list', await openRowMenu())
  await page.locator('.row-menu [data-delete]').first().click()
  await page.waitForTimeout(300)
  check('one delete dialog opens', (await dialogs()) === 1, 'dialogs=' + (await dialogs()))
  await page.locator('.scrim').last().locator('[data-del]').click()
  await page.waitForTimeout(800)
  check('no dialog is left after deleting', (await dialogs()) === 0, 'dialogs=' + (await dialogs()))
  check('the project is gone from the list', (await rows()) === 2, 'rows=' + (await rows()))

  step = 'dialog and Back'
  await openRowMenu()
  await page.locator('.row-menu [data-delete]').first().click()
  await page.waitForTimeout(200)
  await page.goBack()
  await page.waitForTimeout(1500)
  check('a dialog closes when its page is left', (await dialogs()) === 0, 'dialogs=' + (await dialogs()))
  await page.goto(BASE + '/')
  await page.waitForSelector('table.projects a.title')
  check('the abandoned dialog deleted nothing', (await rows()) === 2, 'rows=' + (await rows()))

  step = 'leave while loading'
  await page.evaluate(() => {
    document.querySelector('table.projects a.title').click()
    history.back()
  })
  await page.waitForTimeout(4000)
  const stillList = (await page.locator('table.projects').count()) === 1 && (await page.locator('#editor').count()) === 0
  check('the list stays when the editor is left while loading', stillList)
  if (!stillList) {
    await page.goto(BASE + '/')
    await page.waitForSelector('table.projects a.title')
  }

  step = 'PDF zoom'
  await openFirst()
  await page.waitForSelector('.pdf-page canvas', { timeout: 60_000 })
  await page.waitForTimeout(800)
  const pageWidth = () => page.locator('.pdf-page').first().evaluate((el) => el.getBoundingClientRect().width)
  const label = () => page.locator('[data-zoom="fit"]').innerText()
  const zoomIn = page.locator('[data-zoom="in"]')
  const zoomOut = page.locator('[data-zoom="out"]')
  const w0 = await pageWidth()
  await zoomIn.click()
  await page.waitForTimeout(400)
  const w1 = await pageWidth()
  check('+ enlarges the page', w1 > w0 + 5, `${Math.round(w0)} -> ${Math.round(w1)} (${await label()})`)
  await zoomOut.click()
  await zoomOut.click()
  await page.waitForTimeout(400)
  const w2 = await pageWidth()
  check('− shrinks the page', w2 < w1 - 5, `${Math.round(w1)} -> ${Math.round(w2)} (${await label()})`)

  // pinch (a wheel with ctrlKey) around the pointer, starting from a page wider than the pane:
  // a page that fits is centred and cannot move sideways
  for (let i = 0; i < 9; i++) await zoomIn.click()
  await page.locator('#pdf').evaluate((b) => {
    b.scrollTop = 500
    b.scrollLeft = 150
  })
  for (let i = 0; i < 3; i++) await zoomOut.click()
  await page.waitForTimeout(400)
  const box = await page.locator('#pdf').boundingBox()
  const at = [box.x + box.width * 0.6, box.y + box.height * 0.4]
  const under = () =>
    page.evaluate(([x, y]) => {
      const el = document.elementFromPoint(x, y)?.closest('.pdf-page')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { n: el.dataset.n, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height, w: r.width, h: r.height }
    }, at)
  await page.mouse.move(at[0], at[1])
  const before = await under()
  await page.keyboard.down('Control')
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, -20)
    await page.waitForTimeout(30)
  }
  await page.keyboard.up('Control')
  await page.waitForTimeout(600)
  const after = await under()
  check('pinch / Ctrl + wheel zooms the PDF', before && after && after.w > before.w * 1.1, before && after ? `${Math.round(before.w)} -> ${Math.round(after.w)} (${await label()})` : 'no page under the pointer')
  if (before && after) {
    const dx = Math.abs(after.fx - before.fx) * after.w
    const dy = Math.abs(after.fy - before.fy) * after.h
    check('the point under the pointer stays where it is', before.n === after.n && dx < 3 && dy < 3, `drift ${dx.toFixed(1)}px, ${dy.toFixed(1)}px`)
  }
  const drawn = await page.locator('.pdf-page canvas').first().evaluate((c) => c.width / (c.getBoundingClientRect().width * devicePixelRatio))
  check('the page is redrawn at the new size', drawn > 0.95 && drawn < 1.05, 'canvas / shown = ' + drawn.toFixed(2))
  const textInside = await page
    .locator('.pdf-page .textLayer span')
    .first()
    .evaluate((s) => {
      const r = s.getBoundingClientRect()
      const p = s.closest('.pdf-page').getBoundingClientRect()
      return r.width > 0 && r.left >= p.left - 1 && r.right <= p.right + 1
    })
    .catch(() => false)
  check('the text layer sits inside the page after zooming', textInside)
  await page.locator('[data-zoom="fit"]').click()
  await page.waitForTimeout(400)
  const fit = await page.evaluate(() => {
    const b = document.querySelector('#pdf')
    return { page: document.querySelector('.pdf-page').getBoundingClientRect().width, pane: b.clientWidth, sideways: b.scrollWidth - b.clientWidth }
  })
  check('fit width fits, with nothing to scroll sideways', fit.page <= fit.pane && fit.sideways <= 1, JSON.stringify(fit))

  step = 'narrow PDF pane'
  for (const [width, editorShare] of [[1500, 50], [1250, 50], [1100, 50], [960, 50], [1500, 70], [1100, 65], [1500, 80]]) {
    await page.setViewportSize({ width, height: 900 })
    await page.evaluate((v) => document.querySelector('#center').style.setProperty('--ed', v + '%'), editorShare)
    await page.waitForTimeout(400)
    const r = await page.evaluate(() => {
      const head = document.querySelector('.pdf-head').getBoundingClientRect()
      const buttons = [...document.querySelectorAll('.pdf-head [data-zoom]')].map((b) => b.getBoundingClientRect())
      return { hidden: getComputedStyle(document.querySelector('.pdf-pane')).visibility === 'hidden' || head.width === 0, pane: Math.round(head.width), inside: buttons.every((b) => b.width > 0 && b.left >= head.left - 0.5 && b.right <= head.right + 0.5) }
    })
    if (!r.hidden) check(`zoom buttons in reach: window ${width}px, editor ${editorShare}% (PDF pane ${r.pane}px)`, r.inside)
  }

  step = 'leave while compiling'
  await page.setViewportSize({ width: 1500, height: 900 })
  for (let i = 0; i < 3; i++) {
    await page.locator('#compile').click()
    await toProjects()
    await page.waitForTimeout(i * 300)
    await openFirst()
  }
  await toProjects()
  await page.waitForTimeout(3000)
  check('the list is intact after leaving the editor mid-compile', (await rows()) === 2 && (await dialogs()) === 0, 'rows=' + (await rows()))
  check('no uncaught errors on the page', errors.length === 0, errors.join('\n    '))
} catch (err) {
  check(`ran to the end (stopped at: ${step})`, false, String(err?.message ?? err).split('\n')[0])
} finally {
  await browser.close()
}

for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.detail && !r.ok ? `\n    ${r.detail}` : ''}`)
const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed} of ${results.length} passed`)
process.exit(failed ? 1 : 0)

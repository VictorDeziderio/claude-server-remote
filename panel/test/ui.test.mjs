#!/usr/bin/env node
// Browser test of the overlays (Modal / Drawer in src/components/ui.jsx), on the built panel
// (dist/) served by the real server.js, in a real Chrome (playwright-core, no download: uses the
// installed Chrome — CHROME_PATH, or /usr/bin/google-chrome as on the GitHub runners).
// Covers the bugs of the old hand-made modal:
//   - it sat BELOW the fullscreen terminal (z-50 < z-60): the "Paste" box opened behind it;
//   - selecting text in a field and releasing the mouse on the backdrop closed it;
//   - no focus trap / focus not returned / background still scrollable.
// Usage: npm run build && node test/ui.test.mjs   (npm test runs it; no Chrome -> SKIP, but in CI it fails)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PANEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && fs.existsSync(p))
let chromium
try { ({ chromium } = await import('playwright-core')) } catch { /* not installed */ }
if (!CHROME || !chromium || !fs.existsSync(path.join(PANEL, 'dist', 'index.html'))) {
  console.log(`  SKIP ui test (chrome: ${CHROME || 'none'}, playwright-core: ${!!chromium}, dist: ${fs.existsSync(path.join(PANEL, 'dist', 'index.html'))})`)
  process.exit(process.env.CI ? 1 : 0)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ui-'))
fs.mkdirSync(path.join(ROOT, 'projects', 'demo'), { recursive: true })
// a port the OS says is free right now (listen on 0), instead of a random pick from a small range
// that collided with other test servers now and then
const PORT = await new Promise((resolve, reject) => { const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) }), BASE = `http://127.0.0.1:${PORT}`
const PASS = 'ui-test-only-password'
// isolated tmux socket + no-op session script + fake `claude`: choosing an account restarts the
// project's session and logging an account in starts `claude` — nothing real may run or be touched
const UIBIN = path.join(ROOT, 'bin')
fs.mkdirSync(UIBIN)
fs.writeFileSync(path.join(UIBIN, 'claude'), '#!/usr/bin/env bash\n[ "$1" = "--version" ] && { echo "9.9.9 (Claude Code)"; exit 0; }\necho " Choose the text style that looks best"; sleep 600\n', { mode: 0o755 })
fs.writeFileSync(path.join(ROOT, 'session.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
const env = { ...process.env, PATH: UIBIN + path.delimiter + process.env.PATH, TMUX_TMPDIR: ROOT, SESSION_SCRIPT: path.join(ROOT, 'session.sh'), HOME: ROOT, PANEL_PORT: String(PORT), PANEL_PASSWORD: PASS, PANEL_LOGIN: 'admin', PROJECTS_DIR: path.join(ROOT, 'projects'), PANEL_CONFIG: path.join(ROOT, 'panel.json'), USAGE_MONITOR: '0', AUTO_RESUME: '0', DEPLOY_WEBHOOK_URL: 'http://127.0.0.1:9/never-called' }
delete env.TMUX; delete env.TMUX_PANE
const srv = spawn(process.execPath, ['server.js'], { cwd: PANEL, env, stdio: ['ignore', 'pipe', 'pipe'] })
let logs = ''; srv.stdout.on('data', (d) => { logs += d }); srv.stderr.on('data', (d) => { logs += d })
for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/api/login/info')).ok) break } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 200)) }

let fails = 0, passes = 0
const ok = (name, cond, extra = '') => { console.log((cond ? '  PASS ' : '  FAIL ') + name + (cond ? '' : '   -> ' + extra)); cond ? passes++ : fails++ }
const browser = await chromium.launch({ executablePath: CHROME, headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.goto(BASE + '/')
  await page.fill('input[autocomplete="username"]', 'admin')
  await page.fill('input[type="password"]', PASS)
  await page.keyboard.press('Enter')
  await page.waitForURL(/dashboard/, { timeout: 15000 })

  // ---- light first load: the terminal (xterm), editor and QR code are NOT downloaded on the dashboard
  const loaded = async () => page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()))
  const first = await loaded()
  ok('dashboard does not download the terminal / editor / account code', !first.some((n) => /^(TerminalPage|CodeEditor|Account|xterm)-/.test(n)), first.filter((n) => n.endsWith('.js')).join(' '))
  const mainJs = await page.evaluate(() => performance.getEntriesByType('resource').filter((e) => /\/assets\/index-.*\.js$/.test(e.name)).reduce((s, e) => s + (e.decodedBodySize || 0), 0))
  ok(`main bundle under 600 KB (${Math.round(mainJs / 1024)} KB)`, mainJs > 0 && mainJs < 600 * 1024, String(mainJs))

  // ---- Modal "New project"
  const openBtn = page.getByRole('button', { name: /new project/i }).first()
  await openBtn.click()
  const modal = page.locator('[data-slot="modal"]')
  await modal.waitFor({ timeout: 5000 })
  ok('modal opens with an accessible title', await page.getByRole('dialog', { name: /new project/i }).isVisible())
  ok('focus goes inside the modal', await page.evaluate(() => !!document.activeElement?.closest('[data-slot="modal"]')))
  const z = await modal.evaluate((el) => Number(getComputedStyle(el).zIndex))
  ok(`modal layer is above the fullscreen terminal (z ${z} > 70)`, z > 70, String(z))
  ok('modal is rendered in <body> (portal), not inside the page', await modal.evaluate((el) => el.parentElement === document.body || el.closest('body > div') === el.parentElement))
  ok('background does not scroll while open', await page.evaluate(() => getComputedStyle(document.body).overflow === 'hidden' || document.body.hasAttribute('data-scroll-locked')))

  // select text in the input and release the mouse on the backdrop: must NOT close
  const input = modal.locator('input').first()
  await input.fill('select-me-and-drag-out')
  const ib = await input.boundingBox()
  await page.mouse.move(ib.x + 10, ib.y + ib.height / 2)
  await page.mouse.down()
  await page.mouse.move(20, 20, { steps: 8 })
  await page.mouse.up()
  ok('drag-selecting out of the field does not close the modal', await modal.isVisible())

  // Tab stays inside (focus trap)
  for (let i = 0; i < 12; i++) await page.keyboard.press('Tab')
  ok('Tab keeps the focus inside the modal', await page.evaluate(() => !!document.activeElement?.closest('[data-slot="modal"]')))

  // a real click outside closes it
  await page.mouse.click(15, 15)
  await modal.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
  ok('click outside closes', !(await modal.count()))

  // Escape closes and the focus goes back to the button that opened it
  await openBtn.click(); await modal.waitFor()
  await page.keyboard.press('Escape')
  await modal.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
  ok('Escape closes', !(await modal.count()))
  await page.waitForTimeout(100) // Radix gives the focus back right after unmounting
  ok('focus returns to the button that opened it', await openBtn.evaluate((el) => el === document.activeElement), await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120)))

  // the X button closes
  await openBtn.click(); await modal.waitFor()
  await modal.getByRole('button', { name: /close/i }).first().click()
  await modal.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
  ok('the X button closes', !(await modal.count()))

  // ---- Drawer "Configure project"
  const cfg = page.locator('button[title^="configure"]:visible').first()
  if (await cfg.count()) {
    // the keys list loaded when the drawer opens answers LATE (after the reload done by "create"):
    // that old answer must not replace the newer list
    let releaseOld
    const gate = new Promise((r) => { releaseOld = r; setTimeout(r, 15000) })
    let keyCalls = 0
    await page.route('**/api/chat/keys?*', async (route) => {
      if (++keyCalls === 1) {
        await gate
        await new Promise((r) => setTimeout(r, 200))
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, keys: [{ id: 'stale1', label: 'STALE-KEY', role: 'owner', createdAt: new Date().toISOString() }] }) })
      }
      const r = await route.fetch()
      await route.fulfill({ response: r })
      releaseOld()
    })
    await cfg.click()
    const drawer = page.locator('[data-slot="drawer"]')
    await drawer.waitFor({ timeout: 5000 })
    const db = await drawer.boundingBox()
    ok('drawer opens on the right side, full height', db && Math.round(db.x + db.width) >= 1279 && db.height >= 790, JSON.stringify(db))
    await drawer.locator('[data-testid="disk-section"]').getByText(/project/i).first().waitFor({ timeout: 8000 }).catch(() => {})
    ok('drawer shows the disk use of the project', await drawer.locator('[data-testid="disk-section"]').getByText(/project/i).first().isVisible().catch(() => false))
    // "Chat link": create a link (shown once; no role to pick, every link is an owner link), it is
    // listed, revoke removes it
    {
      const sec = drawer.locator('[data-testid="chatlink-section"]')
      await sec.scrollIntoViewIfNeeded()
      await sec.locator('[data-testid="chatlink-label"]').fill('Phone UI')
      await sec.getByRole('button', { name: /create link/i }).click()
      const fresh = sec.locator('[data-testid="chatlink-fresh"] input')
      await fresh.waitFor({ timeout: 5000 }).catch(() => {})
      const url = await fresh.inputValue().catch(() => '')
      ok('chat link: created link shown once as /remote/<project>?key=<key>', /\/remote\/[^/?]+\?key=[A-Za-z0-9_-]{43}$/.test(url), url)
      const row = sec.locator('[data-testid="chatlink-key"]', { hasText: 'Phone UI' })
      await row.waitFor({ timeout: 5000 }).catch(() => {})
      ok('chat link: listed, no role picker and no guest/limited wording', (await row.count()) === 1 && !(await sec.locator('select').count()) && !/limited|guest/i.test(await sec.innerText().catch(() => 'x')))
      await page.waitForTimeout(600)
      ok('chat link: a late answer of an older keys load is ignored', keyCalls >= 2 && !(await sec.getByText('STALE-KEY').count()) && (await row.count()) === 1, String(keyCalls))
      await page.unroute('**/api/chat/keys?*')
      // copy fails (no clipboard, execCommand refused): says so and leaves the link selected to copy by hand
      await page.evaluate(() => {
        try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true }) } catch { /* ignore */ }
        document.execCommand = () => false
      })
      await sec.getByRole('button', { name: /^copy$/i }).click()
      ok('chat link: failed copy shows an error', await page.getByText(/could not copy/i).first().waitFor({ timeout: 3000 }).then(() => true).catch(() => false))
      ok('chat link: failed copy selects the link for a manual copy', await sec.locator('[data-testid="chatlink-url"]').evaluate((el) => el === document.activeElement && el.selectionStart === 0 && el.selectionEnd === el.value.length && el.value.length > 0))
      await row.getByRole('button', { name: /revoke/i }).click()
      await page.locator('[role="dialog"]').last().getByRole('button', { name: /^revoke$/i }).click()
      await row.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
      ok('chat link: revoke removes it', !(await row.count()) && !(await fresh.count()))
    }
    // typing the name to delete keeps the focus in the field and the drawer where it was
    const del = drawer.locator('[data-testid="delete-confirm"]')
    await del.scrollIntoViewIfNeeded()
    await del.click()
    const scrollOf = () => drawer.evaluate((d) => Math.max(d.scrollTop, ...[...d.querySelectorAll('*')].map((e) => e.scrollTop)))
    const before = await scrollOf()
    await page.keyboard.type('demo', { delay: 30 })
    const typed = await del.inputValue()
    const focused = await del.evaluate((e) => e === document.activeElement)
    const after = await scrollOf()
    ok('drawer: typing the name to delete keeps focus and scroll', typed === 'demo' && focused && Math.abs(after - before) < 4, JSON.stringify({ typed, focused, before, after }))
    await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    ok('drawer: Escape closes', !(await drawer.count()))
  } else ok('configure button found on the dashboard', false, 'no button[title^=configure]')

  // ---- terminal: an image dragged onto it is sent to the project (its path is typed in the terminal)
  await page.goto(BASE + '/terminal/demo')
  const dropZone = page.locator('[data-slot="term-drop"]')
  await dropZone.waitFor({ timeout: 8000 })
  const upDir = path.join(ROOT, 'projects', 'demo', '.chat-uploads')
  await dropZone.evaluate((el) => {
    const dt = new DataTransfer()
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'drop.png', { type: 'image/png' }))
    el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await page.getByText(/1 file\(s\) sent/i).first().waitFor({ timeout: 6000 }).catch(() => {})
  const saved = fs.existsSync(upDir) ? fs.readdirSync(upDir, { recursive: true }).filter((n) => /-drop\.png$/.test(String(n))) : []
  ok('terminal: dropped image is saved in the project and confirmed', saved.length === 1 && (await page.getByText(/1 file\(s\) sent/i).count()) > 0, `saved=${saved}`)
  ok('terminal: drop hint gone after sending', (await page.locator('[data-slot="term-drop-hint"]').count()) === 0)
  ok('terminal: image button opens a file picker for images', (await page.locator('[data-slot="term-pick"]').getAttribute('accept')) === 'image/*')

  // ---- file upload over an existing file: asks in the panel's modal (not window.confirm)
  let nativeDialog = false
  page.on('dialog', (d) => { nativeDialog = true; d.dismiss().catch(() => {}) })
  fs.writeFileSync(path.join(ROOT, 'projects', 'demo', 'same.txt'), 'old')
  await page.goto(BASE + '/files/projects/demo')
  const fileInput = page.locator('input[type="file"]').first()
  await fileInput.waitFor({ state: 'attached', timeout: 8000 })
  await fileInput.setInputFiles({ name: 'same.txt', mimeType: 'text/plain', buffer: Buffer.from('new') })
  const ask = page.locator('[data-slot="modal"]')
  await ask.waitFor({ timeout: 5000 }).catch(() => {})
  ok('overwrite asks in the panel modal, not the browser box', (await ask.count()) === 1 && !nativeDialog)
  if (await ask.count()) {
    await ask.getByRole('button', { name: /replace/i }).click()
    await ask.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    for (let i = 0; i < 20 && fs.readFileSync(path.join(ROOT, 'projects', 'demo', 'same.txt'), 'utf8') !== 'new'; i++) await page.waitForTimeout(150)
    ok('"Replace" overwrites the file', fs.readFileSync(path.join(ROOT, 'projects', 'demo', 'same.txt'), 'utf8') === 'new')
  }
  // ---- big file: sent in 8MB pieces with a progress bar (owner 2026-11-29, ~2GB file behind Cloudflare)
  {
    const big = Buffer.alloc(20 * 1024 * 1024, 7); big[big.length - 1] = 9
    await page.goto(BASE + '/files/projects/demo')
    const inp = page.locator('input[type="file"]').first()
    await inp.waitFor({ state: 'attached', timeout: 8000 })
    await inp.setInputFiles({ name: 'big.bin', mimeType: 'application/octet-stream', buffer: big })
    const bar = await page.locator('[data-testid="upload-progress"]').waitFor({ timeout: 5000 }).then(() => true).catch(() => false)
    const dest = path.join(ROOT, 'projects', 'demo', 'big.bin')
    for (let i = 0; i < 100 && !fs.existsSync(dest); i++) await page.waitForTimeout(150)
    ok('big upload: progress bar shown', bar)
    ok('big upload: file complete on disk (3 pieces)', fs.existsSync(dest) && Buffer.compare(fs.readFileSync(dest), big) === 0)
    await page.locator('[data-testid="upload-progress"]').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    ok('big upload: bar gone at the end', (await page.locator('[data-testid="upload-progress"]').count()) === 0)
  }
  // ---- leaving the editor with unsaved edits asks first (panel modal); Cancel keeps the edits
  fs.writeFileSync(path.join(ROOT, 'projects', 'demo', 'edit.txt'), 'hello')
  await page.goto(BASE + '/files/projects/demo/edit.txt')
  const cm = page.locator('.cm-content')
  await cm.waitFor({ timeout: 10000 })
  await cm.click()
  await page.keyboard.press('End')
  await page.keyboard.type(' world')
  await page.getByRole('button', { name: /^back$/i }).click()
  ok('unsaved edits: leaving asks in the panel modal', await ask.waitFor({ timeout: 3000 }).then(() => true).catch(() => false) && !nativeDialog)
  await ask.getByRole('button', { name: /cancel/i }).click()
  await ask.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
  ok('unsaved edits: Cancel stays in the editor with the edits', page.url().endsWith('/files/projects/demo/edit.txt') && /hello world/.test(await cm.innerText()), page.url())
  await page.locator('nav, main').getByRole('button', { name: 'demo' }).first().click() // breadcrumb
  await ask.waitFor({ timeout: 3000 }).catch(() => {})
  ok('unsaved edits: the breadcrumb asks too', (await ask.count()) === 1)
  await ask.getByRole('button', { name: /discard/i }).click()
  ok('unsaved edits: Discard leaves', await page.waitForURL(/\/files\/projects\/demo$/, { timeout: 5000 }).then(() => true).catch(() => false), page.url())
  ok('unsaved edits: the file is not changed', fs.readFileSync(path.join(ROOT, 'projects', 'demo', 'edit.txt'), 'utf8') === 'hello')
  // keyboard: Space opens a row too (role=button)
  await page.locator('[data-testid="file-row"]', { hasText: 'edit.txt' }).focus()
  await page.keyboard.press(' ')
  ok('file row opens with Space', await page.waitForURL(/edit\.txt$/, { timeout: 5000 }).then(() => true).catch(() => false), page.url())
  await page.goto(BASE + '/dashboard')

  // ---- phone (touch): row actions visible and big enough, editor at 16px, status bar by theme
  {
    const state = await page.context().storageState()
    for (const scheme of ['light', 'dark']) {
      const tctx = await browser.newContext({ storageState: state, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: scheme })
      const tp = await tctx.newPage()
      await tp.addInitScript(() => { try { localStorage.setItem('cr.theme', 'system') } catch { /* ignore */ } })
      await tp.goto(BASE + '/files/projects/demo')
      const bar = await tp.evaluate(() => document.querySelector('meta[name=apple-mobile-web-app-status-bar-style]')?.content)
      ok(`status bar on ${scheme}: ${scheme === 'light' ? 'default (dark text)' : 'black-translucent'}`, bar === (scheme === 'light' ? 'default' : 'black-translucent'), bar)
      if (scheme === 'light') {
        ok('apple-touch-icon is the PNG and it exists', (await tp.evaluate(() => document.querySelector('link[rel=apple-touch-icon]')?.getAttribute('href'))) === '/apple-touch-icon.png' && (await tp.request.get(BASE + '/apple-touch-icon.png')).ok())
        const row = tp.locator('[data-testid="file-row"]', { hasText: 'edit.txt' })
        await row.waitFor({ timeout: 8000 })
        const acts = await row.locator('[data-testid="row-actions"]').evaluate((box) => ({
          opacity: getComputedStyle(box).opacity,
          sizes: [...box.querySelectorAll('a, button')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] }),
          labels: [...box.querySelectorAll('a, button')].map((e) => e.getAttribute('aria-label')),
        }))
        ok('touch: row actions visible without hover', acts.opacity === '1', JSON.stringify(acts))
        ok('touch: row actions are >= 40px targets', acts.sizes.length === 3 && acts.sizes.every(([w, h]) => w >= 40 && h >= 40), JSON.stringify(acts))
        ok('row actions have aria-labels', acts.labels.every(Boolean), JSON.stringify(acts))
        const ov = await tp.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
        ok('touch: files list has no horizontal overflow at 390px', ov)
        await row.click()
        const cm2 = tp.locator('.cm-content')
        await cm2.waitFor({ timeout: 10000 })
        const fz = await cm2.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))
        ok(`touch: editor text is 16px (no iOS zoom on focus): ${fz}`, fz >= 16, String(fz))
      }
      await tctx.close()
    }
  }

  // ---- Settings > Update the panel (shown only with DEPLOY_WEBHOOK_URL)
  await page.goto(BASE + '/settings')
  await page.locator('[data-testid="update-card"]').waitFor({ timeout: 8000 }).catch(() => {})
  ok('Settings shows "Update the panel" with a deploy hook', await page.getByRole('button', { name: /update when idle/i }).isVisible().catch(() => false))
  ok('the deploy hook URL is not shown on the page', !(await page.content()).includes('never-called'))
  await page.goto(BASE + '/dashboard')

  // ---- theme (shadcn on Tailwind v4): the classes the shadcn components use must produce CSS.
  // Under Tailwind v3 classes like rounded-4xl / ring-3 / has-data-[...] silently produced nothing.
  await page.locator('[data-slot="project-card"], [data-slot="stat-card"]').first().waitFor({ timeout: 10000 }).catch(() => {})
  const look = await page.evaluate(() => {
    const px = (v) => parseFloat(v) || 0
    const card = document.querySelector('[data-slot="project-card"], [data-slot="stat-card"]')
    const main = document.querySelector('main')
    const btn = document.querySelector('[data-slot="button"]')
    const probe = document.createElement('span'); probe.className = 'rounded-4xl shadow-xs bg-brand'; document.body.appendChild(probe)
    const ps = getComputedStyle(probe); const out = {
      cardRadius: card ? px(getComputedStyle(card).borderTopLeftRadius) : -1,
      cardBorder: card ? px(getComputedStyle(card).borderTopWidth) : -1,
      mainRadius: main ? px(getComputedStyle(main).borderTopLeftRadius) : -1,
      btnRadius: btn ? px(getComputedStyle(btn).borderTopLeftRadius) : -1,
      probeRadius: px(ps.borderTopLeftRadius), probeRing: ps.boxShadow, probeBg: ps.backgroundColor,
      bg: getComputedStyle(document.body).backgroundColor,
    }
    probe.remove(); return out
  })
  ok('cards: rounded + thin border (theme tokens applied)', look.cardRadius >= 10 && look.cardBorder >= 1, JSON.stringify(look))
  ok('layout "inset": the content is a rounded card on desktop', look.mainRadius >= 8, JSON.stringify(look))
  ok('Tailwind v4 classes of the shadcn components generate CSS (rounded-4xl, shadow-xs, bg-brand)', look.probeRadius >= 20 && look.probeRing !== 'none' && !/rgba\(0, 0, 0, 0\)/.test(look.probeBg), JSON.stringify(look))

  // ---- command palette: Ctrl+K opens, typing filters, Enter navigates, Escape closes
  await page.keyboard.press('Control+k')
  const cmd = page.locator('[data-slot="command-menu"]')
  ok('Ctrl+K opens the command palette', await cmd.waitFor({ timeout: 3000 }).then(() => true).catch(() => false))
  ok('the palette lists the pages and the projects', (await cmd.getByRole('option', { name: /logs/i }).count()) > 0 && (await cmd.getByRole('option', { name: /terminal · demo/i }).count()) > 0)
  await page.keyboard.type('logs')
  ok('typing filters the list', (await cmd.getByRole('option').count()) >= 1 && !(await cmd.getByRole('option', { name: /terminal · demo/i }).count()))
  await page.keyboard.press('Enter')
  ok('Enter opens the selected page', await page.waitForURL(/\/logs$/, { timeout: 5000 }).then(() => true).catch(() => false), page.url())
  ok('the palette closes after running', !(await cmd.count()))
  await page.getByTestId('cmd-open').click()
  ok('the header search button opens it too', await cmd.isVisible().catch(() => false))
  await page.keyboard.press('Escape')
  ok('Escape closes the palette', !(await cmd.count()))
  await page.goto(BASE + '/dashboard')

  // ---- every page of the panel opens without a script error (the Backup page was blank: it read
  // a field of the data before the data arrived)
  {
    const pageErrors = []
    const onErr = (e) => pageErrors.push(e.message)
    page.on('pageerror', onErr)
    const broken = []
    for (const route of ['/dashboard', '/terminal', '/files', '/history', '/report', '/logs', '/backup', '/settings', '/notifications', '/accounts', '/account']) {
      pageErrors.length = 0
      await page.goto(BASE + route)
      await page.waitForTimeout(1200)
      const empty = await page.evaluate(() => !document.querySelector('main') || document.querySelector('main').innerText.trim().length < 5)
      if (pageErrors.length || empty) broken.push(`${route}: ${pageErrors[0] || 'empty page'}`)
    }
    page.off('pageerror', onErr)
    ok('every panel page opens without errors', broken.length === 0, broken.join(' | '))
  }

  // ---- one shared health poll: header pill + dashboard card ask /api/health once, not once each
  let healthCalls = 0
  const countHealth = (r) => { if (r.url().endsWith('/api/health')) healthCalls++ }
  page.on('request', countHealth)
  await page.goto(BASE + '/dashboard'); await page.waitForTimeout(2500)
  page.off('request', countHealth)
  ok(`dashboard asks /api/health once (header + card share it): ${healthCalls}`, healthCalls === 1, String(healthCalls))

  // ---- the header theme button follows a theme change made from the palette
  const themeTitle = () => page.locator('header button[title*="("]').first().getAttribute('title')
  const before = await themeTitle()
  await page.keyboard.press('Control+k'); await page.keyboard.type('theme'); await page.keyboard.press('Enter')
  await page.waitForTimeout(300)
  ok('header theme button follows a change made in the palette', (await themeTitle()) !== before, before)

  // ---- mobile: the modal fits the screen
  await page.setViewportSize({ width: 375, height: 640 })
  await page.getByRole('button', { name: /new project/i }).first().click() // icon-only on the phone: needs its aria-label
  await modal.waitFor()
  const mb = await modal.boundingBox()
  ok('mobile: modal fits inside the screen', mb && mb.x >= 0 && mb.x + mb.width <= 375 && mb.y >= 0 && mb.y + mb.height <= 640, JSON.stringify(mb))

  // ---- several Claude accounts: add one on /account, choose it in Configure, the card shows it
  await page.setViewportSize({ width: 1280, height: 800 })
  // the old address still works: /account -> /accounts (keeps ?login=1)
  await page.goto(BASE + '/account?login=0')
  await page.waitForURL(/\/accounts\?login=0$/, { timeout: 5000 }).catch(() => {})
  ok('old /account address redirects to /accounts', /\/accounts\?login=0$/.test(page.url()), page.url())
  await page.goto(BASE + '/accounts')
  await page.locator('[data-testid="account-new-label"]').fill('Work')
  await page.getByRole('button', { name: /add account/i }).click()
  const loginModal = page.getByRole('dialog', { name: /log in: work/i })
  ok('add account -> its login opens right away', await loginModal.waitFor({ timeout: 8000 }).then(() => true).catch(() => false))
  await loginModal.getByRole('button', { name: /close/i }).first().click()
  await page.locator('[data-testid="account-row"]').nth(1).waitFor({ timeout: 5000 }).catch(() => {})
  const rows = await page.locator('[data-testid="account-row"]').count()
  const newId = await page.locator('[data-testid="account-row"]').nth(1).getAttribute('data-account').catch(() => '')
  ok('account page lists the default + the new account', rows === 2 && /^work-[0-9a-f]{4}$/.test(newId || ''), `${rows} ${newId}`)
  await page.goto(BASE + '/dashboard')
  await page.locator('button[title^="configure"]:visible').first().click()
  const dr = page.locator('[data-slot="drawer"]')
  await dr.waitFor({ timeout: 5000 })
  const sel = dr.locator('[data-testid="project-account"]')
  ok('Configure has the account select with both accounts', (await sel.locator('option').count()) === 2)
  await sel.selectOption(newId)
  const conf = page.getByRole('dialog', { name: /switch claude account/i })
  ok('changing the account asks first (restarts the session)', await conf.waitFor({ timeout: 5000 }).then(() => true).catch(() => false))
  await conf.getByRole('button', { name: /switch and restart/i }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="project-account"]')?.value?.startsWith('work-'), null, { timeout: 20000 }).catch(() => {})
  ok('select shows the chosen account', ((await sel.inputValue().catch(() => '')) || '') === newId)
  ok('panel.json has the project account', (JSON.parse(fs.readFileSync(path.join(ROOT, 'panel.json'), 'utf8')).projects.demo || {}).account === newId)
  await page.keyboard.press('Escape')
  const badge = page.locator('[data-testid="account-badge"]').first()
  ok('project card shows the account label', await badge.waitFor({ timeout: 20000 }).then(async () => /Work/.test(await badge.innerText())).catch(() => false))
  // phone (iPhone 390x844): no horizontal overflow on the dashboard and on /account
  await page.setViewportSize({ width: 390, height: 844 })
  const overflowX = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  await page.waitForTimeout(400)
  const od = await overflowX()
  ok(`phone: dashboard with the account badge has no horizontal overflow (${od}px)`, od <= 0 && await badge.isVisible(), String(od))
  await page.goto(BASE + '/accounts'); await page.locator('[data-testid="account-row"]').nth(1).waitFor({ timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(400)
  const oa = await overflowX()
  ok(`phone: account page has no horizontal overflow (${oa}px)`, oa <= 0, String(oa))
  await page.goto(BASE + '/dashboard'); await page.locator('button[title^="configure"]:visible').first().click()
  await page.locator('[data-slot="drawer"] [data-testid="project-account"]').waitFor({ timeout: 5000 })
  const sb = await page.locator('[data-slot="drawer"] [data-testid="project-account"]').boundingBox()
  ok('phone: the account select fits the drawer', sb && sb.x >= 0 && sb.x + sb.width <= 390, JSON.stringify(sb))
} catch (e) {
  ok('ui test ran to the end', false, e.message + '\n' + logs.slice(-600))
} finally {
  await browser.close()
  srv.kill()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
console.log(`${passes} PASS, ${fails} FAIL${fails ? '' : ' — TUDO OK'}`)
process.exit(fails ? 1 : 0)

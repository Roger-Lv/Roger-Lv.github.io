// Run with a local Playwright installation and the preview server on port 4177.
const { chromium, webkit } = require('playwright')
const assert = require('node:assert/strict')
const base = 'http://127.0.0.1:4177'
const urls = {
  home: '/',
  list: '/articles/',
  archive: '/archives/',
  tags: '/tags/',
  categories: '/categories/',
  about: '/about/',
  legacyProjects: '/research/',
  map: '/visitor-map/',
  legacyLab: '/lab/',
  atlas: '/atlas/',
  guest: '/messageboard/',
  links: '/link/',
  search: '/search/?q=PyTorch',
  read: '/2026/12/04/2026-12-04-pytorch-dcp-checkpoint-commit/',
  math: '/2026/12/10/2026-12-10-sampled-token-opd-minimax-m4/',
  events: '/2026/12/11/2026-12-11-postgresql-listen-notify-outbox-reconnect/',
  figure: '/2026/11/30/2026-11-30-pdd-cross-datacenter-decode-handoff/',
  notFound: '/404.html',
}
async function main() {
  const web = process.env.ENGINE === 'webkit'
  const b = await (web ? webkit : chromium).launch(web ? {} : { channel: 'chrome' })
  try {
    const errors = [],
      report = []
    for (const touch of [false, true]) {
      const context = await b.newContext({
        viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        isMobile: touch,
        hasTouch: touch,
        deviceScaleFactor: touch ? 2 : 1,
      })
      const p = await context.newPage()
      p.setDefaultTimeout(5500)
      p.on('pageerror', (e) => errors.push([p.url(), e.message]))
      p.on('response', (r) => {
        if (r.url().startsWith(base) && r.status() >= 400) errors.push([r.url(), r.status()])
      })
      await p.route('**/*', (route) =>
        route.request().url().startsWith(base) ? route.continue() : route.abort(),
      )
      const goto = async (key) => {
        await p.waitForTimeout(170)
        await p.goto(base + urls[key], { waitUntil: 'domcontentloaded' })
        await p.waitForTimeout(430)
        const overflow = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)
        if (overflow > 2) errors.push([key, 'overflow', overflow])
      }
      const act = async (selector) =>
        touch ? p.locator(selector).first().tap() : p.locator(selector).first().click()
      const visible = (selector) => p.locator(selector).first().waitFor({ state: 'visible' })
      for (const key of Object.keys(urls)) {
        console.log(touch ? 'mobile' : 'desktop', key)
        await goto(key)
        assert.equal(await p.locator('a[href="/research/"], a[href="/lab/"]').count(), 0)
        if (key === 'legacyProjects') {
          await p.waitForURL('**/about/#5-Projects')
          await visible('[id="5-Projects"]')
        }
        if (key === 'home') {
          assert.deepEqual(await p.locator('.mast nav a').allTextContents(), [
            'Articles',
            'Atlas',
            'About',
          ])
          assert.equal(await p.locator('.overview').count(), 0)
          assert.equal(await p.locator('h1').textContent(), 'Roger Lyu')
          const plane = async (i) => {
            await act('.filmstrip [data-index="' + i + '"]')
            await p.waitForFunction(
              (i) => Math.abs(scrollY - i * document.querySelector('.scenes').offsetHeight) < 2,
              i,
            )
          }
          const solar = () => p.evaluate(() => document.querySelector('#horizon').toDataURL())
          const frame0 = await solar()
          await p.waitForTimeout(280)
          assert((await solar()) !== frame0)
          await act('.motion')
          await p.waitForTimeout(200)
          const still = await solar()
          await p.waitForTimeout(200)
          assert.equal((await solar()) === still, true, 'paused horizon moved')
          await act('.motion')
          await act('.sound')
          assert.equal(await p.locator('.sound').getAttribute('aria-pressed'), 'true')
          await act('.sound')
          if (!web && !touch) {
            await p.mouse.wheel(0, 100)
            await p.waitForTimeout(440)
            assert(
              (await p.evaluate(() => scrollY)) > 75,
              'a single wheel notch must advance the page',
            )
          }
          await plane(1)
          await p.locator('.leaf').first().focus()
          await plane(2)
          await p.waitForFunction(() => !!document.querySelector('.tape i'))
          assert.equal(
            await p.locator('.pick-title').textContent(),
            await p.locator('.leaf span').first().textContent(),
          )
          await plane(3)
          await p.waitForTimeout(380)
          const hasWebGL = await p.evaluate(() => !!document.querySelector('#weave.ready'))
          report.push({ touch, hasWebGL })
          if (hasWebGL) {
            await act('.motion')
            const shot = () => p.locator('#weave').screenshot()
            const frame = await shot()
            await p.waitForTimeout(160)
            assert((await shot()).equals(frame), 'paused canvas changed')
            await act('.motion')
            await p.waitForTimeout(320)
            assert(!(await shot()).equals(frame), 'canvas did not animate')
            await act('button.scan')
            assert.equal(await p.locator('#weave').getAttribute('aria-pressed'), 'true')
            await p.waitForTimeout(1350)
            const cloud = await shot()
            assert(!cloud.equals(frame), 'point cloud did not appear')
            await act('.motion')
            await p.waitForTimeout(150)
            const paused = await shot()
            await p.waitForTimeout(225)
            assert((await shot()).equals(paused), 'cloud changed after pause')
            await act('button.scan')
            assert.equal(await p.locator('#weave').getAttribute('aria-pressed'), 'false')
          }
          {
            await plane(2)
            await act('.forward')
            await visible('.pick-title')
            assert.equal(
              await p.locator('.pick-title').textContent(),
              await p.locator('.leaf span').nth(1).textContent(),
            )
            await act('.pick-map')
            await visible('.record-title')
            await p.waitForTimeout(650)
            assert((await p.locator('.atlas-local').textContent()).includes('返回'))
            await goto('home')
          }
          await act('[data-theme-switch]')
          assert.equal(await p.locator('html').getAttribute('data-theme'), 'light')
          await act('[data-menu]')
          await visible('#directory')
          await act('#directory [data-close]')
          await act('[data-search]')
          await p.fill('.finder input', '恢复 12 个权重')
          await p.waitForFunction(
            () =>
              document.querySelector('.feedback').textContent.includes('篇') &&
              !document.querySelector('.feedback').textContent.includes('正在'),
          )
          assert((await p.locator('.results a').first().textContent()).includes('权重'))
          await act('.results a')
          await visible('.post-title')
          await p.waitForTimeout(650)
          assert.equal(await p.locator('html').getAttribute('data-theme'), 'light')
          await act('[data-theme-switch]')
        }
        if (key === 'about') {
          assert.equal(await p.locator('.portraits a img').evaluate((el) => el.naturalWidth), 447)
        }
        if (key === 'list') {
          await act('.pagination .next')
          await p.waitForURL('**/page/2/')
          await act('.pagination .prev')
          await p.waitForURL('**/articles/')
        }
        if (key === 'tags' || key === 'categories') {
          await p.fill('.directory input', 'k8s')
          await visible('.terms a:visible')
          await act('.terms a:visible')
          await visible('.row')
        }
        if (key === 'map') {
          await visible('.visitor-atlas__motion')
          await act('[data-country="SG"]')
          assert((await p.locator('.visitor-atlas__location').innerText()).includes('verified'))
          await p.selectOption('.visitor-atlas__tools select', 'FR')
          assert((await p.locator('.visitor-atlas__location').innerText()).includes('reference'))
        }
        if (key === 'legacyLab') {
          await p.waitForURL('**/atlas/')
          await visible('.record-title')
        }
        if (key === 'atlas') {
          await visible('.record-title')
          await act('.atlas-local')
          await act('.star-neighbours button')
          await act('.atlas-local')
          await act('[data-mode=score]')
          await act('[data-mode=orbit]')
          await act('[data-mode=map]')
          await act('[data-scale="2"]')
          await p.waitForTimeout(460)
          await act('[data-reset]')
          await p.fill('.atlas-filter input[type=search]', 'PyTorch')
          await p.selectOption('.atlas-filter select', 'AI Infrastructure')
          assert((await p.locator('.atlas-record select option').count()) > 0)
          await p.fill('.atlas-filter input[type=search]', 'no_results_xy239')
          await visible('.chart-controls')
          assert.equal(await p.locator('.chart-controls span').innerText(), '暂无匹配')
        }
        if (key === 'read') {
          await visible('.diagram-scroll svg')
          if (touch) await act('[data-index]')
          await act('.toc-link')
          await act('[data-focus]')
          await act('.exit-focus')
          await act('.size button:last-child')
          await act('.quiz-option label')
          await visible('.quiz-feedback p:visible')
        }
        if (key === 'math') await visible('.katex, .prose math')
        if (key === 'events') {
          await act('.study-interactive button:nth-of-type(2)')
          assert((await p.locator('.instrument-actions output').innerText()).startsWith('2'))
        }
        if (key === 'figure') await act('path-figure .next')
      }
      await p.emulateMedia({ reducedMotion: 'reduce' })
      await goto('home')
      if (await p.locator('.motion').isVisible())
        assert.equal(await p.locator('.motion').getAttribute('data-paused'), 'true')
      await context.close()
    }
    console.log(JSON.stringify({ browser: b.version(), report, errors }))
    assert.deepEqual(errors, [])
  } finally {
    await b.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})

const { chromium } = require('playwright')
const fs = require('node:fs')
const samples = []
async function run() {
  const b = await chromium.launch({ channel: 'chrome' })
  const result = { chrome: b.version(), sampleSeconds: 3, samples, frames: [] }
  try {
    for (const touch of [false, true]) {
      for (const port of [4178, 4177]) {
        for (let pass = 0; pass < 3; pass++) {
          const p = await b.newPage({
            viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
            deviceScaleFactor: touch ? 2 : 1,
            isMobile: touch,
            hasTouch: touch,
          })
          await p.route('**/*', (r) =>
            r.request().url().startsWith('http://127.0.0.1') ? r.continue() : r.abort(),
          )
          await p.addInitScript(() => {
            window.metric = { lcp: 0, cls: 0, work: 0 }
            new PerformanceObserver((list) => {
              for (const e of list.getEntries()) metric.lcp = Math.round(e.startTime)
            }).observe({ type: 'largest-contentful-paint', buffered: true })
            new PerformanceObserver((list) => {
              for (const e of list.getEntries()) if (!e.hadRecentInput) metric.cls += e.value
            }).observe({ type: 'layout-shift', buffered: true })
            new PerformanceObserver((list) => {
              for (const e of list.getEntries()) metric.work += Math.max(0, e.duration - 50)
            }).observe({ type: 'longtask', buffered: true })
            window.frames = []
            const prototype = CanvasRenderingContext2D.prototype,
              clear = prototype.clearRect
            prototype.clearRect = function (...args) {
              if (this.canvas.id === 'horizon') window.frames.push(performance.now())
              return clear.apply(this, args)
            }
            const gl = WebGL2RenderingContext.prototype,
              draw = gl.drawArrays
            gl.drawArrays = function (...args) {
              // Both drawing passes belong to a single animation frame.
              if (!window.inFrame) {
                window.frames.push(performance.now())
                window.inFrame = true
                requestAnimationFrame(() => {
                  window.inFrame = false
                })
              }
              return draw.apply(this, args)
            }
          })
          await p.goto('http://127.0.0.1:' + port + '/')
          await p.waitForTimeout(900)
          samples.push({
            touch,
            port,
            pass,
            ...(await p.evaluate(() => ({
              ...metric,
              fcp: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime),
              bytes: [
                ...performance.getEntriesByType('navigation'),
                ...performance.getEntriesByType('resource'),
              ].reduce((s, e) => s + e.transferSize, 0),
            }))),
          })
          if (port === 4177 && pass === 2) {
            for (const mode of ['corona', 'cloud']) {
              if (mode === 'cloud') {
                await p.click('.filmstrip [data-index="3"]')
                await p.waitForTimeout(1500)
                await p.click('button.scan')
                await p.waitForTimeout(1300)
              }
              const intervals = await p.evaluate(async () => {
                frames = []
                await new Promise((r) => setTimeout(r, 3000))
                return frames.slice(1).map((n, i) => n - frames[i])
              })
              intervals.sort((a, b) => a - b)
              const rate = Math.round(((intervals.length + 1) / 3) * 10) / 10
              const pause = await p.evaluate(async () => {
                document.querySelector('.motion').click()
                await new Promise((r) => setTimeout(r, 120))
                frames = []
                await new Promise((r) => setTimeout(r, 450))
                return frames.length
              })
              result.frames.push({
                touch,
                mode,
                rate,
                p95: intervals[Math.floor(intervals.length * 0.95)],
                pause,
              })
              await p.click('.motion')
            }
          }
          await p.close()
        }
      }
    }
  } finally {
    await b.close()
  }
  fs.writeFileSync('review/eclipse-metrics.json', JSON.stringify(result, null, 2))
}
run()

'use strict'

const { escapeHTML } = require('hexo-util')
const models = require('../lib/living-systems')

// Each anchor belongs to a published section. Keep source manuscripts, search
// snippets and the headings used by Butterfly's table of contents intact.
const indexTitles = {
  pod: 'The last request before a Pod shuts down',
  juice: 'Where a JuiceFS read finds its data',
  relay: 'An order arrives while the relay reconnects',
  gpu: 'Traffic across hosts in a four-GPU ring',
  research: 'Two evidence trails in Deep Research',
  opd: 'How one sampled token changes an update'
}
const placements = [
  ['pod', '2026-12-09-go-http-graceful-shutdown', '4-在发布现场给最后一个请求留出时间'],
  ['juice', '2026-12-09-juicefs-beginners-guide-kubernetes-vfs-fuse-io', '8-1-缓存不是一个统一盒子'],
  ['relay', '2026-12-11-postgresql-listen-notify-outbox-reconnect', '3-调换两步，关闭启动空档'],
  ['gpu', '2026-10-12-从零搞懂GPU集群调度', '3-2-拓扑感知调度-让-物理距离-参与决策'],
  ['research', '2026-03-03-🦌-DeerFlow', '5-子代理系统-Subagents'],
  ['opd', '2026-12-10-sampled-token-opd-minimax-m4', '八、接近实际工程的-OPD-训练伪代码']
]

function figure (key) {
  if (!Object.hasOwn(models, key)) throw new Error('Unknown living_system ' + key)
  const { title, label, scenarios, run } = models[key]
  const cases = Object.entries(scenarios).map(([name, value]) => [name, run(value)])
  const lanes = [...new Set(cases.flatMap(([, events]) => events.flatMap(([, changes]) => Object.keys(changes))))]
  const options = cases.map(([name]) => '<option>' + escapeHTML(name) + '</option>').join('')
  const fallback = cases.map(([name, events]) =>
    '<details><summary>' + name + '</summary><ol>' + events.map(([phase, , text]) =>
      '<li>' + escapeHTML(phase + ' · ' + text) + '</li>').join('') + '</ol></details>').join('')
  const model = escapeHTML(JSON.stringify({ lanes, cases: cases.map(([, events]) => events) }))
  return `<figure class="system-study" id="study-${key}" data-model="${model}">
    <figcaption><strong>${title}</strong><small>Model · Each column marks an event. Spacing does not indicate duration.</small></figcaption>
    <div class="study-fallback">${fallback}</div>
    <div class="study-interactive" hidden>
      <label>${label}<select>${options}</select></label>
      <div class="event-score"></div>
      <div class="event-note" aria-live="polite" aria-atomic="true"></div>
      <div class="instrument-actions"><button type="button">Play</button><button type="button">Step</button><button type="button">Reset</button><output></output></div>
    </div>
  </figure>`
}

hexo.extend.tag.register('living_system', ([key]) => figure(key))
hexo.extend.filter.register('after_render:html', function (html) {
  if (!html.includes('id="post-info"')) return html
  const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1]
  if (!canonical) return html
  const slug = decodeURIComponent(new URL(canonical).pathname.replace(/index\.html$/, '').replace(/%(?![\da-f]{2})/gi, '%25')).split('/').filter(Boolean).pop()
  const item = placements.find(([, prefix]) => slug?.startsWith(prefix))
  if (!item || html.includes('id="study-' + item[0] + '"')) return html
  const [key, , id] = item
  const heading = new RegExp('(<h[1-6] id="' + id + '"[^>]*>[\\s\\S]*?<\\/h[1-6]>)')
  if (!heading.test(html)) {
    this.log.warn('Missing living_system section: ' + id)
    return html
  }
  return html.replace(heading, title => title + figure(key))
}, 28)

hexo.extend.filter.register('after_render:html', function (html) {
  if (!html.includes('class="lab-desk"')) return html
  const posts = this.locals.get('posts').toArray()
  const links = placements.map(([key, prefix]) => {
    const article = posts.find(p => p.slug.startsWith(prefix) && !p.hidden && p.indexing !== false && !p.password)
    if (!article) return ''
    return `<a href="/${escapeHTML(article.path)}#study-${key}">${indexTitles[key]} ↗</a>`
  })
  return html.replace('<!-- living-systems -->', '<section class="study-index"><h2>Living Systems</h2>' + links.join('') + '</section>')
}, 28)

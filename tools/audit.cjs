const fs = require('node:fs')
const { decodeHTML } = require('entities')
const assert = require('node:assert/strict')
const { posts } = require('../public/atlas/posts.json')
const old = process.argv[2]
function files(dir) {
  return new Set(
    fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.html') && !f.startsWith('.git/')),
  )
}
const routes = files('public')
let links = 0
const problems = new Set(),
  tags = [
    'class="highlight',
    'class="mermaid-wrap"',
    '<path-figure ',
    'class="post-quiz"',
    'class="system-study"',
    'class="katex"',
    '<math',
  ]
const count = (html, s) => html.split(s).length - 1
const metrics = Object.fromEntries(tags.map((s) => [s, 0]))
for (const f of routes) {
  const html = fs.readFileSync('public/' + f, 'utf8')
  for (const link of html.matchAll(/\b(?:href|src)="(\/[^"]+)"/g)) {
    let uri = decodeHTML(link[1]).split(/[?#]/)[0]
    if (uri.startsWith('//')) continue
    try {
      uri = decodeURIComponent(uri)
    } catch {}
    links++
    if (!fs.existsSync('public' + uri + (uri.endsWith('/') ? 'index.html' : ''))) problems.add(uri)
  }
  if (!/^20\d\d\//.test(f)) continue
  const original = old ? fs.readFileSync(old + '/' + f, 'utf8') : null
  for (const tag of tags) {
    metrics[tag] += count(html, tag)
    if (original) assert.equal(count(html, tag), count(original, tag), f + ' ' + tag)
  }
  const json = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1])
  assert.equal(json['@type'], 'BlogPosting')
  assert.equal(
    decodeURIComponent(new URL(json.url).pathname).normalize('NFC'),
    ('/' + f).replace(/index.html$/, '').normalize('NFC'),
  )
  const ids = (s) => [...s.matchAll(/<h[1-6] id="([^"]+)"/g)].map((m) => m[1])
  if (original) for (const id of ids(original)) if (!ids(html).includes(id)) problems.add(f + '#' + id)
}
for (const post of posts)
  assert(
    routes.has((decodeURIComponent(post.url).slice(1) + 'index.html').normalize('NFC')) ||
      fs.existsSync('public' + decodeURIComponent(post.url) + 'index.html'),
  )
if (old) for (const f of files(old)) if (!routes.has(f)) problems.add(f)
const xml = fs.readFileSync('public/search.xml', 'utf8')
assert.equal(count(xml, '<entry>'), posts.length)
assert(fs.existsSync('public/.nojekyll'))
assert(fs.existsSync('public/.well-known/vercount-verify-csd9sd9cqmseyj44ma9a6wcy.txt'))
console.log(
  JSON.stringify(
    { pages: routes.size, posts: posts.length, links, metrics, problems: [...problems] },
    null,
    2,
  ),
)
if (problems.size) process.exitCode = 1

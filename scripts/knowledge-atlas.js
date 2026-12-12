'use strict'

const { stripHTML, unescapeHTML } = require('hexo-util')

// Categories define the regions on the map. Only shared canonical tags create edges.
const groups = {
  'AI Infrastructure': ['AI Infra', 'GPU', 'CUDA', '调度器', 'NCCL', 'RDMA', '组网', 'MLSys', 'Infrastructure', '分布式训练', '硬件与算力', '大模型系统'],
  'Cloud Native': ['Kubernetes', '云原生', '容器', '容器与虚拟化', '虚拟化', 'Docker', '控制面'],
  'AI Agents': ['Agent', 'Agent 系统', 'Agent基础设施', 'Agent工程', 'Agent 安全', 'langgraph', 'Flowise', 'deepresearch', 'GraphRAG', 'RAG', '上下文压缩'],
  'Language Models': ['大模型', '人工智能', '大模型训练', '大模型推理', '推理加速', '强化学习', 'SFT', 'Longformer', 'moe', '深度学习', '神经网络', '机器学习'],
  'Systems': ['Go', 'Rust', '后端', '计算机网络', '数据库', '分布式中间件', '系统编程', '分布式系统', '网络与安全', '操作系统', 'Linux', 'SDN', 'Redis', '网络与系统', '体系结构']
}
const region = new Map(Object.entries(groups).flatMap(([key, names]) => names.map(name => [name, key])))

function abstract (post) {
  const clean = value => unescapeHTML(stripHTML(String(value))).replace(/\s+/g, ' ').trim()
  let plain = clean(post.description || post.excerpt || '')
  if (!plain) {
    for (const paragraph of post.content.matchAll(/<p>[^]*?<\/p>/g)) {
      plain = clean(paragraph[0])
      if (plain.length > 12) break
    }
  }
  if (!plain) {
    plain = Array.from(post.content.matchAll(/<h[23][^>]*>[^]*?<\/h[23]>/g), match => clean(match[0])).slice(0, 4).join(' · ')
  }
  return plain.length > 108 ? plain.slice(0, 108) + '…' : plain
}
// A deterministic spring layout calculated once per build. Anchor the six
// fields separately, so filtering by date never rearranges the surviving nodes.
function layout (posts) {
  const degree = new Map()
  for (const p of posts) for (const t of p.tags) degree.set(t, (degree.get(t) || 0) + 1)
  function angle (key) {
    let h = 2166136261
    for (const c of key) h = Math.imul(h ^ c.codePointAt(0), 16777619)
    return (h >>> 0) / 4294967296 * 2 * Math.PI
  }
  for (const name of new Set(posts.map(p => p.group))) {
    const points = posts.filter(p => p.group === name).map(p => {
      const theta = angle(p.url)
      let x = 14 * Math.cos(theta), y = 14 * Math.sin(theta)
      for (const tag of p.tags) {
        const a = angle(tag)
        x += 26 * Math.cos(a)
        y += 26 * Math.sin(a)
      }
      return { p, x, y, dx: 0, dy: 0 }
    })
    const pairs = []
    for (let i = 0; i < points.length; i++) {
      const a = points[i]
      for (let j = 0; j < i; j++) {
        const b = points[j]
        let affinity = 0
        for (const tag of a.p.tags) {
          if (b.p.tags.includes(tag)) affinity += 1 / degree.get(tag)
        }
        pairs.push({ a, b, affinity })
      }
    }
    for (let k = 0; k < 135; k++) {
      const step = .76 - .65 * k / 135
      for (const a of points) {
        a.dx = -.027 * a.x
        a.dy = -.027 * a.y
      }
      for (const { a, b, affinity } of pairs) {
        const x = a.x - b.x, y = a.y - b.y
        const r2 = x * x + y * y + .01, r = Math.sqrt(r2)
        const force = 3.2 / r2 + .38 * Math.max(0, 13 / r - 1) - affinity * .39
        a.dx += x * force
        a.dy += y * force
        b.dx -= x * force
        b.dy -= y * force
      }
      for (const a of points) {
        a.x += step * Math.max(-9, Math.min(9, a.dx))
        a.y += step * Math.max(-9, Math.min(9, a.dy))
      }
    }
    const extent = Math.max(1, ...points.map(a => Math.hypot(a.x, a.y)))
    for (const { p, x, y } of points) {
      p.xy = [x, y].map(v => Math.round(v * 1000 / extent))
    }
  }
}

hexo.extend.generator.register('knowledge-atlas', function (locals) {
  const posts = locals.posts.sort('date', -1).filter(p => p.indexing !== false && p.published !== false && !p.password && !p.hidden)
  const records = posts.map(post => {
    const categories = post.categories.map(c => c.name)
    const tags = post.tags.map(tag => locals.tagIndex.byName.get(tag.name)?.name || tag.name)
    return {
      title: post.title, date: post.date.format('YYYY-MM-DD'), url: this.config.root + post.path.split('/').map(encodeURIComponent).join('/'),
      categories, tags: [...new Set(tags)], group: categories.map(c => region.get(c)).find(Boolean) || 'Other',
      summary: abstract(post)
    }
  })
  layout(records)
  return { path: 'atlas/posts.json', data: JSON.stringify({ groups: [...Object.keys(groups), 'Other'], posts: records }) }
})

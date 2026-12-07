'use strict'

const { escapeHTML, full_url_for: fullUrlFor, url_for: urlFor } = require('hexo-util')

const fold = name => name.normalize('NFKC').toLowerCase()
const synonyms = {
  Kubernetes: ['k8s'], Agent: ['智能体'], 'AI Infra': ['AIInfra', 'AI-Infra', 'AI Infrastructure'],
  Go: ['Golang'], 强化学习: ['RL'], 人工智能: ['AI']
}
const preferred = ['Linux', 'Rust', 'LLM', 'PyTorch', 'LangGraph', 'RAG', 'MoE',
  'NVML', 'Python', 'Claude', 'C++', 'Macvlan', 'Skill', 'MicroVM', ...Object.keys(synonyms)]
const names = new Map(preferred.map(name => [fold(name), name]))
for (const [name, aliases] of Object.entries(synonyms)) {
  for (const alias of aliases) names.set(fold(alias), name)
}

hexo.locals.set('tagIndex', () => {
  const groups = new Map()
  const byName = new Map()
  for (const tag of hexo.locals.get('tags').toArray()) {
    if (!tag.length) continue
    const key = fold(names.get(fold(tag.name)) || tag.name)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(tag)
  }
  const entries = Array.from(groups, ([key, members]) => {
    members.sort((a, b) => b.length - a.length || a.name.localeCompare(b.name, 'en'))
    const canonical = members.find(tag => tag.name === names.get(key)) || members[0]
    let posts = canonical.posts
    if (members.length > 1) {
      const ids = new Set(members.flatMap(tag => tag.posts.map(post => post._id)))
      posts = hexo.locals.get('posts').filter(post => ids.has(post._id))
    }
    const entry = { name: canonical.name, path: canonical.path, length: posts.length, posts, members }
    for (const member of members) byName.set(member.name, entry)
    return entry
  })
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  const cloud = new (hexo.model('Tag').Query)(entries.map(({ name, path, length }) => ({ name, path, length })))
  return { entries, byName, cloud }
})

hexo.extend.helper.register('articleTags', function (tags) {
  return [...new Set(tags.map(tag => this.site.tagIndex.byName.get(tag.name)).filter(Boolean))]
})

// Use the stock tag paginator for canonical archives. Historical paths, including
// numbered pages, point to the same page of the merged (at least as long) archive.
hexo.extend.filter.register('after_init', function () {
  const generate = this.extend.generator.get('tag')
  this.extend.generator.register('tag', async function (locals) {
    const groups = locals.tagIndex.entries
    const pages = await generate.call(this, { ...locals, tags: groups })
    const perPage = this.config.tag_generator.per_page
    for (const group of groups) {
      for (const member of group.members) {
        if (member.path === group.path) continue
        const total = perPage ? Math.ceil(member.length / perPage) : 1
        for (let number = 1; number <= total; number++) {
          const suffix = number === 1 ? '' : (this.config.pagination_dir || 'page') + '/' + number + '/'
          const path = group.path.replace(/\/?$/, '/') + suffix
          const href = escapeHTML(urlFor.call(this, path))
          const canonical = escapeHTML(fullUrlFor.call(this, path))
          const label = escapeHTML(group.name)
          pages.push({
            path: member.path.replace(/\/?$/, '/') + suffix + 'index.html',
            data: `<!doctype html><html lang="en"><meta charset="utf-8"><title>${label}</title><link rel="canonical" href="${canonical}"><meta http-equiv="refresh" content="0;url=${href}"><a href="${href}">${label}</a></html>`
          })
        }
      }
    }
    return pages
  })
})

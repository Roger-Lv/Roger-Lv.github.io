'use strict'

const { escapeHTML, full_url_for: fullUrlFor, url_for: urlFor } = require('hexo-util')

// These paths were published before the category names were consolidated.
const redirects = {
  AIInfra: 'AI Infra',
  'agent-lower': 'Agent',
  'agent-lower/page/2': 'Agent',
  '智能体': 'Agent',
  'kubernetes-upper': 'Kubernetes',
  'llm-lower': '大模型',
  LLM: '大模型',
  'rust-lower': 'Rust',
  Golang: 'Go',
  RL: '强化学习',
  '网络': '计算机网络',
  '推理': '大模型推理'
}

hexo.extend.generator.register('former-category-urls', function (locals) {
  return Object.entries(redirects).map(([oldPath, name]) => {
    const category = locals.categories.findOne({ name })
    if (!category || !category.length) {
      throw new Error(`Missing destination category ${name} for ${oldPath}`)
    }
    const pageSuffix = oldPath.match(/\/page\/\d+$/)?.[0] || ''
    const path = category.path.replace(/\/$/, '') + pageSuffix + '/'
    const target = escapeHTML(urlFor.call(this, path))
    const canonical = escapeHTML(fullUrlFor.call(this, path))
    return {
      path: `${this.config.category_dir}/${oldPath}/index.html`,
      data: `<!doctype html><html lang="en"><meta charset="utf-8"><title>${escapeHTML(name)}</title>
<link rel="canonical" href="${canonical}"><meta http-equiv="refresh" content="0;url=${target}">
<a href="${target}">${escapeHTML(name)}</a></html>`
    }
  })
})

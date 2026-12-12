/* Rank recommendations by shared tags, preserving site order within each tag. */
'use strict'

hexo.extend.helper.register('related_posts', function (currentPost, allPosts) {
  const matches = new Map()
  currentPost.tags.forEach(tag => {
    allPosts.forEach(post => {
      if (post.path === currentPost.path || !post.tags.some(other => other.name === tag.name)) return
      const match = matches.get(post.path)
      if (match) match.weight++
      else matches.set(post.path, { post, weight: 1 })
    })
  })

  if (!matches.size) return ''
  const { limit, date_type: dateType } = hexo.theme.config.related_post
  const entries = Array.from(matches.values())
    .sort((a, b) => b.weight - a.weight)
    .slice(0, limit || 6)
    .map(({ post }) => ({ path: post.path, title: post.title, date: dateType === 'updated' ? post.updated : post.date }))
  return this.partial('includes/post/related-posts', { entries })
})

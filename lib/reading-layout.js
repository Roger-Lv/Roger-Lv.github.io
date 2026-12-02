'use strict'

// An inline box keeps a named protocol together while still allowing very narrow
// screens or enlarged text to wrap inside the box when necessary.
const technicalTerms = /\b(?:Simple\s*\/\s*LL Protocol|Ring AllReduce|GPUDirect RDMA|Kata Containers|KV Cache|GPU Operator|AI Infrastructure|Cloud Native)\b/gi

function typesetTitle (element, start, inner, end) {
  if (inner.includes('class="technical-term"') || inner.includes('class="title-subject"')) return element
  // An author's explicit phrase break takes precedence over an inferred subtitle.
  if (start.startsWith('<h1') && !inner.includes('<')) {
    const parts = /^([^：]{2,22})(：)([^：]{12,})$/u.exec(inner)
    if (parts) inner = '<span class="title-subject">' + parts[1] + '<span class="title-stop">' + parts[2] + '</span></span><span class="title-deck">' + parts[3] + '</span>'
  }
  const text = inner.split(/(<[^>]+>)/g).map(part =>
    part.startsWith('<') ? part : part.replace(technicalTerms, '<span class="technical-term">$&</span>')
  ).join('')
  return start + text + end
}

function groupDates (markup, created, publishedDay, updated, updatedDay) {
  const dates = publishedDay === updatedDay ? [created] : [created, updated]
  return '<span class="post-meta-date">' + dates.map(date => '<span class="edition-date">' + date + '</span>').join('') + '</span>'
}

// Shorten only revisions whose permanent commit links are present in the same
// opening note. Leave command examples, checksums and unlinked identifiers intact.
function sourceNote (paragraph) {
  const commits = new Set(Array.from(paragraph.matchAll(/href="https:\/\/github\.com\/[^"/]+\/[^"/]+\/commit\/([\da-f]{40})"/g), match => match[1]))
  if (!commits.size) return paragraph
  const compact = paragraph.replace(/<code>([\da-f]{40})<\/code>/g, (element, hash) =>
    commits.has(hash) ? '<code title="' + hash + '">' + hash.slice(0, 10) + '</code>' : element
  )
  return compact === paragraph ? paragraph : compact.replace('<p>', '<p class="edition-source-note">')
}

function readingLayout (html, scriptUrl) {
  html = html.replace(/(<a\b[^>]*\bclass="article-title"[^>]*>)([\s\S]*?)(<\/a>)/g, typesetTitle)
  if (!html.includes('id="post-info"')) return html
  html = html.replace(/(<h1 class="post-title">)([\s\S]*?)(<\/h1>)/, typesetTitle)
  html = html.replace(/<span class="post-meta-date">((?:<i\b[^>]*><\/i>)?<span class="post-meta-label">[^<]*<\/span><time class="post-meta-date-created"[^>]*>([^<]+)<\/time>)<span class="post-meta-separator">\|<\/span>((?:<i\b[^>]*><\/i>)?<span class="post-meta-label">[^<]*<\/span><time class="post-meta-date-updated"[^>]*>([^<]+)<\/time>)<\/span>/, groupDates)
  html = html.replace(/(<article\b[^>]*\bid="article-container"[^>]*>)([\s\S]*?)(?=<h[1-6]\b|<\/article>)/, (whole, start, introduction) =>
    start + introduction.replace(/<p>[\s\S]*?<\/p>/g, sourceNote)
  )
  if (!html.includes('src="/js/reading-navigation.js?')) {
    html = html.replace('</body>', '<script defer src="' + scriptUrl + '"></script></body>')
  }
  return html
}

module.exports = readingLayout

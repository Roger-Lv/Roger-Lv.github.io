'use strict'

const { eastAsianWidth } = require('eastasianwidth')

// Pandoc's plain-text tables align cells by display columns, including CJK text.
function cells(line, starts) {
  const columns = starts.map(() => '')
  let offset = 0
  let column = 0
  for (const ch of line) {
    if (column + 1 < starts.length && offset >= starts[column + 1]) column++
    columns[column] += ch
    const width = eastAsianWidth(ch)
    offset += width === 'F' || width === 'W' ? 2 : 1
  }
  return columns.map(cell => cell.trim())
}

function pipeTable(block) {
  const lines = block.trimEnd().split('\n')
  const framed = /^ +-+ *$/.test(lines[0])
  if (framed) { lines.shift(); lines.pop() }
  const [heading, separator, ...body] = lines
  const starts = [...separator.matchAll(/-+/g)].map(m => m.index)
  const groups = framed ? body.join('\n').split(/\n[ \t]*\n/).map(row => row.split('\n')) : body.map(row => [row])
  const rows = groups.map(group => {
    const parts = group.map(line => cells(line, starts))
    return starts.map((_, i) => parts.map(row => row[i]).filter(Boolean).join(' '))
  })
  const pipe = row => '| ' + row.map(cell => cell.replace(/\|/g, '\\|')).join(' | ') + ' |'
  return [cells(heading, starts), starts.map(() => '---'), ...rows].map(pipe).join('\n')
}

module.exports = function manuscriptTables(content) {
  // Match fenced examples first so aligned terminal output stays literal.
  return content.replace(
    /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\1[ \t]*$|^  -+[ \t]*\n  \S[^\n]*\n  -+(?: +-+)+[ \t]*\n[\s\S]*?^  -+[ \t]*$|^  \S[^\n]*\n  -+(?: +-+)+[ \t]*\n  \S[^\n]*(?:\n  \S[^\n]*)*/gm,
    (block, fence) => fence ? block : pipeTable(block)
  )
}

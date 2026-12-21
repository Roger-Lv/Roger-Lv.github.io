'use strict'

const { escapeHTML } = require('hexo-util')

// Rows share a time scale. Segments must be disjoint, in milliseconds.
module.exports = function durationFigure({ title, labels, rows, note }) {
  const seconds = (ms) => (ms / 1000).toFixed(3) + ' s'
  const totals = rows.map(({ ms }) => {
    if (!ms.length || ms.length !== labels.length || ms.some(v => !Number.isFinite(v) || v < 0))
      throw new Error('Invalid duration row in ' + title)
    return ms.reduce((sum, v) => sum + v, 0)
  })
  const max = Math.max(...totals)
  if (!(max > 0)) throw new Error('Missing durations in ' + title)
  const series = rows.map(({ name, ms }, i) => {
    const bars = ms.map((v, j) =>
      '<span data-part="' + j + '" style="width:' + (100 * v / max) + '%"></span>').join('')
    const values = ms.map((v, j) =>
      '<div data-part="' + j + '">' + escapeHTML(labels[j]) + '<b>' + seconds(v) + '</b></div>').join('')
    return '<div class="duration-line"><span>' + escapeHTML(name) + '</span><b>' +
      seconds(totals[i]) + '</b></div><div class="duration-plot" aria-hidden="true">' + bars +
      '</div><div class="duration-values">' + values + '</div>'
  }).join('')
  return '<div class="duration-figure" role="group" aria-label="' + escapeHTML(title) +
    '"><div class="duration-title">' + escapeHTML(title) + '</div>' + series +
    '<div class="duration-note">' + escapeHTML(note) + '</div></div>'
}

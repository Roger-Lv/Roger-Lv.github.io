'use strict'

const { observations } = require('../source/visitor-map/atlas.json')
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' })
const checked = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'
}).format(new Date(observations.date + 'T00:00:00Z'))
const entries = observations.countries.map(code =>
  `<li><span>${regionNames.of(code)}</span><small>${code}</small></li>`
).join('')

const card = `<section id="visitor-map" class="visitor-atlas" aria-labelledby="visitor-map-title" lang="en">
  <h2 id="visitor-map-title">Visitor map</h2>
  <div class="visitor-atlas__spread">
    <div class="visitor-atlas__figure" hidden>
      <div class="visitor-atlas__sky"><canvas width="640" height="400" aria-hidden="true"></canvas></div>
      <div class="visitor-atlas__tools">
        <select aria-label="Locate a country or region on the globe"><option value="">Locate a region</option></select>
        <button type="button" class="visitor-atlas__motion">Pause rotation</button>
      </div>
      <p class="visitor-atlas__location" role="status"></p>
      <p>Shading shows approximate night at the current time.</p>
    </div>
    <div class="visitor-atlas__register">
      <div class="visitor-atlas__key">Mapped regions</div>
      <ul class="visitor-atlas__places" aria-label="Verified visitor regions">${entries}</ul>
      <p class="visitor-atlas__date">Verified <time datetime="${observations.date}">${checked}</time></p>
      <p class="visitor-atlas__views"><span id="vercount_value_site_pv"></span> site page views</p>
      <details class="visitor-atlas__details">
        <summary>Live country counts</summary>
        <a class="visitor-atlas__report" href="https://flagcounter.me/details/kRf" rel="external noreferrer">
          <img data-visitor-counter data-ll-status="native" loading="eager" src="https://flagcounter.me/kRf" referrerpolicy="no-referrer" alt="Live visitor counts for this profile by country or region. Open the full report." />
        </a>
        <a class="visitor-atlas__full" href="https://flagcounter.me/details/kRf" rel="external noreferrer">Full report ↗</a>
      </details>
    </div>
  </div>
</section>`

function addVisitorMap(html) {
  if (!html.includes('class="profile-opening"') || html.includes('id="visitor-map"')) return html
  // The article body closes directly before the profile's outer column and its TOC.
  const end = /(<\/div>\s*<\/div>\s*<div class="aside-content" id="aside-content">)/
  if (!end.test(html)) return html
  return html.replace(end, match => card + match)
    .replace('</head>', '<link rel="stylesheet" href="/visitor-map/atlas.css?v=3"></head>')
    .replace('</body>', '<script defer src="/visitor-map/atlas.js?v=4"></script></body>')
}

module.exports = { addVisitorMap }

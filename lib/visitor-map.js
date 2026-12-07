'use strict'

const card = `<section id="visitor-map" class="visitor-atlas" aria-labelledby="visitor-map-title" lang="en">
  <div class="visitor-atlas__sky">
    <canvas width="700" height="530" aria-hidden="true"></canvas>
    <button type="button" class="visitor-atlas__motion" hidden>Pause rotation</button>
  </div>
  <div class="visitor-atlas__caption">
    <h2 id="visitor-map-title">Visitor map</h2>
    <p data-pin-date hidden></p>
    <p><span id="vercount_value_site_pv"></span> site page views</p>
  </div>
  <details class="visitor-atlas__details" open>
    <summary>Profile visitors by country or region</summary>
    <div class="visitor-atlas__records">
      <a class="visitor-atlas__report" href="https://flagcounter.me/details/kRf" rel="external noreferrer">
        <img data-visitor-counter src="https://flagcounter.me/kRf" referrerpolicy="no-referrer" alt="Flag Counter’s current country counts for this profile. Open the full report." />
      </a>
      <label class="visitor-atlas__finder" hidden>Locate on globe
        <select aria-label="Locate a country or region on the globe"><option value="">Choose a country or region</option></select>
      </label>
      <p class="visitor-atlas__source"><span>Since 7 Dec 2026</span><a href="https://flagcounter.me/details/kRf" rel="external noreferrer">Full report ↗</a></p>
    </div>
  </details>
</section>`

function addVisitorMap(html) {
  if (!html.includes('class="profile-opening"') || html.includes('id="visitor-map"')) return html
  // The article body closes directly before the profile's outer column and its TOC.
  const end = /(<\/div>\s*<\/div>\s*<div class="aside-content" id="aside-content">)/
  if (!end.test(html)) return html
  return html.replace(end, match => card + match)
    .replace('</head>', '<link rel="stylesheet" href="/visitor-map/atlas.css?v=2"></head>')
    .replace('</body>', '<script defer src="/visitor-map/atlas.js?v=2"></script></body>')
}

module.exports = { addVisitorMap }

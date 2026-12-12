import { stage, inks } from './stage.js'
import { contours } from './terrain.js?v=isolines1'

const root = document.querySelector('.knowledge')
const find = selector => root.querySelector(selector)
const canvas = find('canvas')
const query = find('input[type=search]')
const group = find('.atlas-filter select')
const date = find('input[type=range]')
const all = find('input[type=checkbox]')
const picker = find('.atlas-record select')
const card = find('.atlas-card')
const status = find('[role=status]')
const local = find('.atlas-local')
const scales = [...root.querySelectorAll('[data-scale]')]
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const tau = Math.PI * 2
const camera = { x: 0, y: 0, zoom: 1 }
const topicName = name => (typeof GLOBAL_CONFIG !== 'undefined' && GLOBAL_CONFIG.localSearch?.topicNames?.[name]) || name
const fold = value => value.normalize('NFKC').toLowerCase()
const shared = (a, b) => a.tags.filter(t => b.tags.includes(t))
const clamp = (x, a, b) => Math.min(b, Math.max(a, x))
let labels = [], flight, origin
let posts, groups, months, matches, clock, selected, tag, drag
let nodes, plots, links, hits = [], cached, lens = false, zoomFrame = 0

// Score only observed tag co-occurrence. Rare tags weigh more. Compute
// neighbours for the entire filtered set, even when drawing just the latest 96.
function network () {
  const index = new Map()
  for (const node of matches) {
    for (const key of node.tags) {
      if (!index.has(key)) index.set(key, [])
      index.get(key).push(node)
    }
  }
  links = []
  const seen = new Set()
  const visible = new Set(nodes)
  for (const a of matches) {
    const scores = new Map()
    for (const key of a.tags) {
      const cohort = index.get(key)
      for (const b of cohort) {
        if (a !== b) scores.set(b, (scores.get(b) || 0) + 1 / cohort.length)
      }
    }
    a.related = [...scores.keys()].sort((x, y) => scores.get(y) - scores.get(x))
    a.weight = [...scores.values()].reduce((sum, v) => sum + v, 0)
    if (!visible.has(a)) continue
    for (const b of a.related.filter(n => visible.has(n)).slice(0, 2)) {
      const key = [a.id, b.id].sort().join('/')
      if (seen.has(key)) continue
      links.push([a, b])
      seen.add(key)
    }
  }
  for (const plot of plots) {
    const freq = new Map()
    for (const p of plot.members) for (const t of p.tags) freq.set(t, (freq.get(t) || 0) + 1)
    plot.subject = [...freq].filter(([, count]) => count > 1).sort((a,b) => b[1]-a[1])[0]?.[0]
    plot.bridges = new Map()
    for (const p of plot.total) for (const q of p.related) {
      if (q.color > plot.color) plot.bridges.set(q.color, (plot.bridges.get(q.color) || 0) + 1)
    }
  }
}

// Gaussian density of the points actually drawn. Rebuild only for a new filter
// or viewport, never on hover, pan or magnification.
function relief (width, height, points, radius) {
  const pitch = 4, cols = Math.ceil(width / pitch), rows = Math.ceil(height / pitch)
  const field = new Float32Array((cols + 1) * (rows + 1))
  const sigma = radius * .197 / pitch
  for (const node of points) {
    const x = node.x / pitch, y = node.y / pitch
    for (let j = Math.max(0, Math.floor(y - 3*sigma)); j <= Math.min(rows, y + 3*sigma); j++) {
      for (let i = Math.max(0, Math.floor(x - 3*sigma)); i <= Math.min(cols, x + 3*sigma); i++) {
        field[j*(cols + 1)+i] += Math.exp(-((i-x)**2+(j-y)**2) / (2*sigma*sigma))
      }
    }
  }
  const peak = field.reduce((a,b) => Math.max(a,b), .001)
  for (let i = 0; i < field.length; i++) field[i] = Math.sqrt(field[i] / peak) * 10
  return contours(field, cols, rows, pitch, 11)
}

// Resolve collisions at the current screen scale. Start from the same
// tag-based coordinates each time, without running a continuous simulation.
function separate (members, gap, x, y, radius) {
  for (let pass = 0; pass < 42; pass++) {
    for (let i=0; i<members.length; i++) {
      const a = members[i]
      for (let j=0; j<i; j++) {
        const b = members[j]
        const dx = (a.x-b.x) || .002, dy = (a.y-b.y) || .001
        const square = dx*dx+dy*dy
        if (square>=gap*gap) continue
        const k = .49*(gap/Math.sqrt(square)-1)
        a.x += dx*k
        a.y += dy*k
        b.x -= dx*k
        b.y -= dy*k
      }
      const reach = Math.hypot((a.x-x)/1.18,a.y-y)
      if (reach>radius) {
        a.x = x+(a.x-x)*radius/reach
        a.y = y+(a.y-y)*radius/reach
      }
    }
  }
}

// The edge of each raised plate follows the radial extent of the articles
// plotted on it. Interpolate the support function to soften sparse regions.
function plate(plot) {
  const path=new Path2D()
  const count=96
  for(let i=0;i<count;i++){
    const a=tau*i/count, c=Math.cos(a), s=Math.sin(a)
    let reach=.64
    for(const n of plot.members){
      const dx=(n.x-plot.x)/plot.radius/1.18,dy=(n.y-plot.y)/plot.radius
      reach=Math.max(reach,dx*c+dy*s)
    }
    const r=(reach+.17)*plot.radius
    const x=plot.x+1.18*c*r,y=plot.y+s*r
    if(i)path.lineTo(x,y)
    else path.moveTo(x,y)
  }
  path.closePath()
  return path
}
function land(ctx, plot, color, dark, zoom) {
  const {shape,x,y,radius}=plot
  const small=radius<60, thickness=small?4:7
  const paper=dark?'#1b211f':'#faf9f4'
  ctx.save()
  ctx.translate(0,thickness)
  ctx.fillStyle=color
  ctx.shadowColor='#14191833'
  ctx.shadowOffsetY=5
  ctx.shadowBlur=11
  ctx.fill(shape)
  ctx.shadowColor='transparent'
  ctx.lineWidth=.75/zoom
  for(let i=0;i<3;i++){
    ctx.fillStyle=paper;ctx.fill(shape)
    ctx.strokeStyle=color;ctx.globalAlpha=.6;ctx.stroke(shape)
    ctx.globalAlpha=1
    ctx.translate(0,-thickness/3)
  }
  ctx.fillStyle=paper
  ctx.fill(shape)
  const wash=ctx.createLinearGradient(x-radius,y-radius,x+radius,y+radius)
  wash.addColorStop(0,color+'08')
  wash.addColorStop(1,color+(dark?'40':'32'))
  ctx.fillStyle=wash
  ctx.fill(shape)
  ctx.lineWidth=1/zoom
  ctx.strokeStyle=color
  ctx.globalAlpha=.8
  ctx.stroke(shape)
  ctx.restore()
}

function arrange (w, h) {
  if (cached?.w === w && cached.h === h) return
  const cols = Math.min(plots.length, w < 550 ? 2 : 3)
  const rows = Math.ceil(plots.length / cols)
  const dx = w / cols, dy = h / rows
  const radius = Math.min(dx * .308, (dy - 48) * .386)
  plots.forEach((plot, i) => {
    const count = Math.min(cols, plots.length - Math.floor(i / cols) * cols)
    const x = dx * (i % cols + .5 + (cols - count) / 2)
    const y = dy * (Math.floor(i / cols) + .5) - 13
    Object.assign(plot, { x, y, radius })
    const one = plot.members.length === 1
    const spread = Math.min(1.55,1.05 + .4 * (1-plot.members.length/plot.total.length))
    for (const node of plot.members) {
      node.x = x + (one ? 0 : node.xy[0] * radius * .00112 * spread)
      node.y = y + (one ? 0 : node.xy[1] * radius * .00096 * spread)
    }
    const gap = radius*Math.min(.49, 1.48/Math.sqrt(plot.members.length))
    separate(plot.members,gap,x,y,radius)
    plot.shape=plate(plot)
  })
  cached = { w, h, paths: relief(w,h,nodes,radius) }
}

function draw ({ ctx, width: w, height: h, dark }) {
  hits = []
  labels = []
  if (!nodes?.length) return
  arrange(w,h)
  const ink = inks(dark)[0]
  const colors = dark
    ? ['#9bd2cb','#ddb783','#b7b0de','#d8997a','#a6bf87','#c696a1']
    : ['#135e63','#864b20','#5d517d','#9b402b','#415f3f','#74505b']
  const paper = dark ? '#1b211f' : '#faf9f4'
  const z = camera.zoom
  const small = w < 550
  const overview = z < .74 && !lens
  const active = selected.related.filter(n => !tag || n.tags.includes(tag))
  const activeSet = new Set(lens || tag ? active : active.slice(0, 7))
  const project = p => ({
    x: (p.x-w/2) * z + w/2 + camera.x,
    y: (p.y-h/2) * z + h/2 + camera.y
  })
  function circle ({ x, y }, r, color, stroke = false) {
    ctx.beginPath()
    ctx.arc(x,y,r,0,tau)
    if (stroke) { ctx.strokeStyle = color; ctx.stroke() }
    else { ctx.fillStyle = color; ctx.fill() }
  }
  function bridge (a,b,bend=.075) {
    ctx.beginPath()
    ctx.moveTo(a.x,a.y)
    ctx.quadraticCurveTo((a.x+b.x)/2+(b.y-a.y)*bend,(a.y+b.y)/2-(b.x-a.x)*bend,b.x,b.y)
    ctx.stroke()
  }
  function type (text, x, y, font, color = ink, max = w) {
    ctx.font = font
    ctx.lineWidth = 4
    ctx.strokeStyle = paper
    ctx.lineJoin = 'round'
    ctx.strokeText(text, x, y, max)
    ctx.fillStyle = color
    ctx.fillText(text,x,y,max)
  }
  ctx.textAlign = 'center'
  if(!lens){
    ctx.save()
    ctx.strokeStyle=ink
    ctx.globalAlpha=.24
    ctx.lineWidth=.9
    ctx.beginPath()
    for(let x=w/2%44;x<w;x+=44)for(let y=h/2%44;y<h;y+=44){
      ctx.moveTo(x-1.8,y);ctx.lineTo(x+1.8,y)
      ctx.moveTo(x,y-1.8);ctx.lineTo(x,y+1.8)
    }
    ctx.stroke()
    ctx.restore()
  }
  ctx.lineWidth = 1
  if (overview) {
    flight = null
    // Width encodes the number of distinct cross-field pairs sharing a tag.
    for (const a of plots) for (const b of plots) {
      const count = a.bridges.get(b.color)
      if (!count) continue
      ctx.strokeStyle = colors[a.color]
      ctx.globalAlpha = .23
      ctx.lineWidth = .35 + .47 * Math.log2(count + 1)
      bridge(a,b,.14)
    }
    ctx.globalAlpha = 1
    for (const p of plots) {
      const radius = p.radius * (.26 + .48 * Math.sqrt(p.total.length / matches.length))
      const color = colors[p.color]
      circle(p,radius,paper)
      ctx.lineWidth = 1
      for (let i=0; i<6; i++) {
        ctx.globalAlpha = i ? .22 : 1
        circle(p,radius + i*3.2,color,true)
      }
      ctx.globalAlpha = 1
      type(String(p.total.length),p.x,p.y+6,'23px FolioBook,serif',color)
      type(p.name,p.x,p.y+radius+34,small?'500 12px FolioSans,sans-serif':'520 17px FolioSans,sans-serif',ink, w/2-10)
      hits.push({ ...p, plot:p, reach:radius+17 })
    }
    return
  }

  if (!lens) {
    ctx.save()
    ctx.translate(w/2+camera.x,h/2+camera.y)
    ctx.scale(z,z)
    ctx.translate(-w/2,-h/2)
    for(const plot of plots) land(ctx,plot,colors[plot.color],dark,z)
    for (let i=1; i<cached.paths.length; i++) {
      ctx.globalAlpha = i % 3 ? .15 : .26
      ctx.lineWidth = (i % 3 ? .8 : 1.12) / z
      ctx.strokeStyle = colors[0]
      ctx.stroke(cached.paths[i])
    }
    ctx.strokeStyle = ink
    ctx.lineWidth = .9 / z
    ctx.globalAlpha = tag ? .025 : nodes.length > 160 ? .095 : .22
    for (const [a,b] of links) bridge(a,b)
    ctx.restore()
    if (z < 1.7) for (const p of plots) {
      const { x,y } = project(p)
      const baseline = y + p.radius*z*1.14 + (small?19:25)
      type(p.name,x,baseline,small?'560 12px FolioSans,sans-serif':'520 17px FolioSans,sans-serif',colors[p.color], small?w/2-14:Math.max(162,w/3-14))
    }
    hits = nodes.map(node => ({ ...project(node),node }))
  } else {
    // Refocus without inventing new links: only first-degree neighbours
    // of the pinned record, ordered by overlap, are on this sheet.
    const radius = small ? Math.min(w*.39,h*.35) : Math.min(w*.192,h*.336)
    const rings = Math.max(1, Math.ceil(Math.sqrt(active.length/10)))
    let offset = 0
    ctx.lineWidth = .8
    for (let i=1; i<=rings && active.length; i++) {
      const r = radius * (.22+.78*i/rings)
      const count = Math.min(active.length-offset, Math.ceil(active.length*(2*i-1)/(rings*rings)))
      ctx.globalAlpha = .24
      ctx.setLineDash([3,4])
      circle({ x:w/2,y:h/2 },r,ink,true)
      ctx.setLineDash([])
      for (let j=0; j<count; j++) {
        const angle = (j/count+i*.036)*tau - Math.PI/2
        hits.push({ x:w/2+r*Math.cos(angle),y:h/2+r*Math.sin(angle),node:active[offset++] })
      }
    }
    hits.push({x:w/2,y:h/2,node:selected})
  }
  let progress = 1
  if (flight) {
    const u = reduced.matches ? 1 : clamp((performance.now()-flight.start)/(lens ? 440 : 360),0,1)
    progress = 1 - (1-u)**3
    for (const p of hits) {
      // Keep other territories anchored when the focus returns to the map.
      const from = flight.points.get(p.node) || (lens ? flight.seed : null)
      if (!from) continue
      const dx = p.x - from.x, dy = p.y - from.y
      const arc = (lens ? 1 : -1) * .34 * progress * (1-progress)
      p.x = from.x + progress*dx - arc*dy
      p.y = from.y + progress*dy + arc*dx
    }
    if (u<1) requestAnimationFrame(clock.redraw)
    else flight = null
  }
  const center = hits.find(point => point.node===selected)
  if (center) {
    ctx.lineWidth = 1.4
    ctx.strokeStyle = colors[selected.color]
    ctx.globalAlpha = active.length > 42 && lens ? .32 : .68
    for (const p of hits) if (activeSet.has(p.node)) bridge(center,p,lens ? .13 : .08)
  }
  for (const p of hits) {
    const n = p.node, active = activeSet.has(n), current = n===selected
    const radius = Math.min(small ? 3.2 : 4.6, (hits.length>150 ? 1.75 : 2.8) + n.weight*.28 + (z>1.65 ? 1 : 0))
    ctx.globalAlpha = tag && !active && !current ? .17 : 1
    ctx.lineWidth = 1.35
    if (active || current) circle(p,radius+2,paper)
    if(current){
      ctx.globalAlpha=.14
      circle(p,16,colors[n.color])
      ctx.globalAlpha=1
      circle(p,9,paper)
    }
    circle(p,current ? 5.3 : radius,colors[n.color])
    if (current || (active && !lens)) circle(p,current ? 9.5 : radius+2.5,colors[n.color],true)
  }
  ctx.globalAlpha = 1
  function shorten (label, max) {
    const glyphs = Array.from(label)
    if (ctx.measureText(label).width <= max) return label
    while (glyphs.length && ctx.measureText(glyphs.join('') + '…').width > max) glyphs.pop()
    return glyphs.join('') + '…'
  }
  if (lens) {
    ctx.font = '600 17px FolioSans,sans-serif'
    type(shorten(selected.title,w-42), w/2, 32, ctx.font)
    type(selected.date + '   /   ' + selected.group, w/2, 54, '12px monospace', colors[selected.color])
    if (progress<.85) return
    ctx.globalAlpha = (progress-.85)/.15
    if (!active.length) {
      type('No shared tags in this selection',w/2,h*.64,'14px sans-serif')
      return
    }
    if (small) {
      const entries = hits.filter(p => p!==center).slice(0,2)
      entries.forEach(({node},i) => {
        ctx.font = '14px FolioSans,sans-serif'
        const y = h-50+26*i
        type(shorten(node.title,w-28),w/2,y,ctx.font,colors[node.color])
        labels.push({node,x:6,y:y-17,w:w-12,h:24})
      })
    } else {
      // Table of contents in the margins keeps names off the graph.
      for (const side of [-1,1]) {
        const entries = hits.filter(p => p!==center && (p.x-w/2)*side>0).slice(0,5).sort((a,b)=>a.y-b.y)
        const width = Math.min(220,w*.25)
        entries.forEach((p,i) => {
          const { node } = p
          const y = 68 + (i+.5)*(h-90)/entries.length
          const x = side<0 ? 14+width/2 : w-14-width/2
          ctx.lineWidth = .75
          ctx.globalAlpha = .45
          ctx.strokeStyle = colors[node.color]
          bridge(p,{x:x-side*width/2,y},.05)
          ctx.globalAlpha = 1
          ctx.font = '14px FolioSans,sans-serif'
          type(shorten(node.title,width),x,y-4,ctx.font)
          type(tag || shared(node,selected)[0],x,y+16,'12px monospace',colors[node.color],width)
          labels.push({node,x:x-width/2,y:y-23,w:width,h:46})
        })
      }
    }
    return
  }

  if (z < 1.65) return

  // Give the chosen article first claim on type space. Suppress collisions
  // and never stretch glyphs to force a full-length title into a narrow view.
  const priority = n => n === selected ? 10000 : n.weight + (activeSet.has(n) ? 50 : 0)
  const candidates = hits.slice().sort((a,b) => priority(b.node)-priority(a.node))
  for (const { x,y,node } of candidates) {
    if (x<0 || x>w || y<0 || y>h || labels.length>=(small?5:11)) continue
    if (tag && node!==selected && !activeSet.has(node)) continue
    const detail = z >= 3.2
    const font = node === selected ? '600 15px FolioSans,sans-serif' : '13px FolioSans,sans-serif'
    ctx.font = font
    const limit = Math.min(w*.55,detail ? 214 : 144)
    const title = shorten(node.title,limit)
    const width = ctx.measureText(title).width+12
    const height = detail ? 42 : 23
    const x0 = clamp(x-width/2, 3, w-width-3)
    const y0 = [y-height-12,y+12].find(v => v>=3 && v+height<=h-3 &&
      !hits.some(p => p.x>x0-5 && p.x<x0+width+5 && p.y>v-5 && p.y<v+height+5) &&
      !labels.some(b => b.x<x0+width && x0<b.x+b.w && b.y<v+height && v<b.y+b.h))
    if (y0===undefined) continue
    labels.push({node,x:x0,y:y0,w:width,h:height})
    ctx.fillStyle = paper
    ctx.globalAlpha = .91
    ctx.fillRect(x0,y0,width,height)
    ctx.globalAlpha = 1
    type(title,x0+width/2,y0+16,font)
    if (detail) {
      const label = node===selected ? node.date : shared(selected,node)[0] || node.date
      type(label,x0+width/2,y0+33,'11px monospace',colors[node.color],width)
    }
  }
}

function preview (node, center = false, preserveTag = false) {
  selected = node
  if (!preserveTag) tag = null
  card.hidden = !node
  updateStatus()
  picker.hidden = !node
  find('.atlas-record').hidden = !node
  clock.redraw()
  if (!node) return
  if (center && node.x !== undefined) {
    camera.x = (canvas.clientWidth / 2 - node.x) * camera.zoom
    camera.y = (canvas.clientHeight / 2 - node.y) * camera.zoom
  }
  find('.record-index').textContent = String(node.id+1).padStart(3,'0')+' / '+posts.length
  picker.value = node.id
  find('time').textContent = node.date + '  ·  ' + node.categories.map(topicName).join(' / ')
  const title = find('.record-title')
  title.textContent = node.title + ' ↗'
  title.href = node.url
  find('.atlas-card p').textContent = node.summary
  const tags = find('.star-tags')
  tags.replaceChildren()
  for (const key of node.tags) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = key
    button.setAttribute('aria-pressed', String(key === tag))
    button.addEventListener('click', () => {
      tag = key === tag ? null : key
      for (const item of tags.children) item.setAttribute('aria-pressed', String(item.textContent === tag))
      neighbours()
      updateStatus()
      clock.redraw()
    })
    tags.append(button)
  }
  neighbours()
}
function neighbours () {
  const slot = find('.star-neighbours')
  const related = selected.related.filter(n => !tag || n.tags.includes(tag))
  slot.textContent = related.length ? 'Shared tags · ' + related.length : 'No shared tags in this selection'
  for (const other of related.slice(0, 3)) {
    const link = document.createElement('button')
    link.type = 'button'
    link.onclick = () => { focusNode(other); canvas.focus({ preventScroll: true }) }
    link.textContent = other.title
    link.title = shared(other, selected).join(' · ')
    slot.append(link)
  }
}

function updateStatus () {
  const overview = camera.zoom < .74
  canvas.style.touchAction = !lens && camera.zoom>1 ? 'none' : 'pan-y'
  local.textContent = lens ? 'Back to map' : 'Explore links'
  const count = lens && selected ? selected.related.filter(n => !tag || n.tags.includes(tag)).length : 0
  status.textContent = !nodes.length ? 'No matches' : lens ? count + (count === 1 ? ' link' : ' links')
    : overview ? plots.length + (plots.length === 1 ? ' field' : ' fields') + ' · ' + matches.length : nodes.length + ' / ' + matches.length
  for (const button of scales) {
    const level = overview ? .5 : camera.zoom < 1.65 ? 1 : camera.zoom < 3.2 ? 2 : 4
    button.setAttribute('aria-pressed', String(!lens && level === Number(button.dataset.scale)))
  }
}
function reset () {
  cancelAnimationFrame(zoomFrame)
  zoomFrame = 0
  lens = false
  origin = flight = null
  Object.assign(camera, { x:0, y:0, zoom:1 })
  if (selected && !nodes.includes(selected)) preview(nodes[0])
  updateStatus()
  clock.redraw()
}
function focusNode (node) {
  if (!node) return
  cancelAnimationFrame(zoomFrame)
  zoomFrame = 0
  if (!lens) origin = selected
  const points = new Map(hits.filter(p => p.node).map(p => [p.node,p]))
  flight = reduced.matches ? null : {
    points, start: performance.now(),
    seed: points.get(node) || { x:canvas.clientWidth/2, y:canvas.clientHeight/2 }
  }
  lens = true
  preview(node, false, selected === node)
  if (canvas.getBoundingClientRect().bottom < 120) canvas.scrollIntoView({ block:'center' })
}
function returnToMap () {
  if (!lens) return reset()
  lens = false
  flight = reduced.matches || camera.zoom < .74 ? null : {
    points: new Map(hits.filter(p => p.node).map(p => [p.node,p])),
    start: performance.now()
  }
  preview(origin)
  origin = null
}
function filter () {
  const term = fold(query.value.trim())
  const cutoff = months[date.value]
  find('.atlas-date output').textContent = cutoff
  date.setAttribute('aria-valuetext',cutoff)
  find('.atlas-histogram').querySelectorAll('i').forEach((bar,i)=>bar.classList.toggle('past',i<=Number(date.value)))
  matches = posts.filter(p => p.month <= cutoff && (!group.value || p.group === group.value) && p.text.includes(term))
  plots = groups.map((name, color) => {
    const total = matches.filter(n => n.group === name)
    const members = all.checked || term || group.value ? total : total.slice(0, 16)
    return { name, color, members, total }
  }).filter(c => c.members.length)
  const shown = new Set(plots.flatMap(c => c.members))
  nodes = matches.filter(n => shown.has(n))
  cached = null
  hits = []
  labels = []
  network()
  picker.replaceChildren(...matches.map(n => new Option(n.title, n.id)))
  reset()
  preview(nodes[0])
}
function zoom (target, anchor, immediate = false) {
  cancelAnimationFrame(zoomFrame)
  zoomFrame = 0
  if (lens) returnToMap()
  flight = null
  const z = clamp(target,.5,4)
  const start = { ...camera }
  const next = { x:0, y:0, zoom:z }
  if (z > 1 && anchor) {
    next.x = anchor[0] - (anchor[0] - camera.x)*z/camera.zoom
    next.y = anchor[1] - (anchor[1] - camera.y)*z/camera.zoom
  } else if (z>1 && selected?.x !== undefined) {
    const mx = (z-1)*canvas.clientWidth/2, my = (z-1)*canvas.clientHeight/2
    next.x = clamp((canvas.clientWidth/2-selected.x)*z, -mx, mx)
    next.y = clamp((canvas.clientHeight/2-selected.y)*z, -my, my)
  }
  const begin = performance.now()
  function move (now) {
    const t = immediate || reduced.matches ? 1 : clamp((now-begin)/370,0,1)
    const u = t*t*(3-2*t)
    for (const key of ['x','y','zoom']) camera[key] = start[key] + u*(next[key]-start[key])
    if (t===1) updateStatus()
    clock.redraw()
    zoomFrame = t<1 ? requestAnimationFrame(move) : 0
  }
  move(begin)
}
function nearest (e) {
  const rect = canvas.getBoundingClientRect()
  for (const b of labels) {
    const x = e.clientX-rect.left, y = e.clientY-rect.top
    if (x>=b.x && x<=b.x+b.w && y>=b.y && y<=b.y+b.h) return b
  }
  let best, distance = Infinity
  for (const p of hits) {
    const d = Math.hypot(p.x+rect.left-e.clientX,p.y+rect.top-e.clientY)
    if (d < distance && d < (p.reach || (e.pointerType === 'touch' ? 18 : 11))) {
      distance = d
      best = p
    }
  }
  return best
}
function navigate (step) {
  const list = lens ? hits.map(p => p.node) : nodes
  if (!list.length) return
  const node = list[(list.indexOf(selected) + step + list.length) % list.length]
  if (lens) focusNode(node)
  else {
    if (camera.zoom<1) reset()
    preview(node, camera.zoom>1)
  }
}

async function init () {
  const response = await fetch('/atlas/posts.json')
  if (!response.ok) throw new Error('Missing article index')
  const data = await response.json()
  groups = data.groups
  posts = data.posts.map((p, id) => ({
    ...p, id, color: groups.indexOf(p.group), month: p.date.slice(0, 7),
    text: fold([p.title, ...p.categories, ...p.categories.map(topicName), ...p.tags].join(' '))
  }))
  months = [...new Set(posts.map(n => n.month))].sort()
  for (const name of groups) group.add(new Option(name, name))
  const histogram = document.createElement('span')
  histogram.className='atlas-histogram'
  histogram.setAttribute('aria-hidden','true')
  const totals=months.map(month=>posts.filter(p=>p.month===month).length)
  for(const total of totals){
    const bar=document.createElement('i')
    bar.style.height=(3+25*total/Math.max(...totals))+'px'
    histogram.append(bar)
  }
  date.before(histogram)
  date.max = months.length - 1
  date.value = date.max
  clock = stage(canvas, draw, { playing: false })
  if (!clock) throw new Error('Canvas unavailable')
  find('.atlas-filter').hidden = find('.atlas-spread').hidden = false
  for (const control of [query, group, date, all]) control.addEventListener('input', filter)
  picker.addEventListener('change', () => {
    const node = posts[picker.value]
    if (lens || !nodes.includes(node)) focusNode(node)
    else {
      if (camera.zoom<1) reset()
      preview(node, camera.zoom>1)
    }
  })
  for (const button of scales) button.onclick = () => zoom(Number(button.dataset.scale))
  local.onclick = () => lens ? returnToMap() : focusNode(selected)
  find('[data-reset]').onclick = reset
  canvas.addEventListener('wheel', e => {
    if (!lens && (e.ctrlKey || e.metaKey || document.activeElement === canvas)) {
      e.preventDefault()
      const r = canvas.getBoundingClientRect()
      zoom(camera.zoom*Math.exp(-e.deltaY*.002), [e.clientX-r.left-r.width/2, e.clientY-r.top-r.height/2], true)
    }
  }, { passive: false })
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !e.isPrimary) return
    canvas.setPointerCapture(e.pointerId)
    drag = { x:e.clientX, y:e.clientY, left:camera.x, top:camera.y, moved:false }
  })
  canvas.addEventListener('pointermove', e => {
    if (!e.isPrimary) return
    if (drag) {
      const dx = e.clientX-drag.x, dy = e.clientY-drag.y
      if (!drag.moved && Math.hypot(dx,dy)<5) return
      drag.moved = true
      if (lens || camera.zoom<.74) return
      cancelAnimationFrame(zoomFrame)
      zoomFrame = 0
      const pad = camera.zoom*.5-.12
      camera.x = clamp(drag.left+dx,-canvas.clientWidth*pad,canvas.clientWidth*pad)
      camera.y = clamp(drag.top+dy,-canvas.clientHeight*pad,canvas.clientHeight*pad)
      clock.redraw()
      return
    }
    if (e.pointerType === 'touch') return
    const hit = nearest(e)
    canvas.style.cursor = hit ? 'pointer' : lens ? 'default' : 'grab'
    if (!lens && hit?.node && hit.node!==selected && !tag && !zoomFrame && !flight) preview(hit.node)
  })
  canvas.addEventListener('pointerup', e => {
    if (!e.isPrimary || !drag) return
    const hit = nearest(e)
    if (!drag.moved) {
      if (hit?.plot) {
        group.value = hit.plot.name
        filter()
      } else if (hit?.node) {
        if (lens && hit.node === selected) location.assign(selected.url)
        else focusNode(hit.node)
      } else if (lens) returnToMap()
    }
    drag = null
  })
  canvas.addEventListener('lostpointercapture', () => { drag = null })
  canvas.addEventListener('keydown', e => {
    if (e.key === 'Enter' && selected) location.assign(selected.url)
    else if (e.key === ' ') local.click()
    else if (e.key === '+' || e.key === '=') zoom(camera.zoom*2)
    else if (e.key === '-') zoom(camera.zoom/2)
    else if (e.key === 'Home') reset()
    else if (e.key === 'Escape') returnToMap()
    else if (e.key.startsWith('Arrow')) navigate(['ArrowUp', 'ArrowLeft'].includes(e.key) ? -1 : 1)
    else return
    e.preventDefault()
  })
  filter()
  const pinned=new URLSearchParams(location.search).get('post')
  if (pinned) {
    const norm=url=>{try{return decodeURIComponent(url).normalize('NFC')}catch{return url}}
    const entry=posts.find(p=>norm(p.url)===norm(pinned))
    if(entry)focusNode(entry)
  }
  document.fonts?.ready.then(()=>clock.redraw())
}
init().catch(() => {
  root.classList.add('failed')
  find('.atlas-error').hidden=false
  find('.atlas-error').textContent='The map could not load. Please try again.'
})

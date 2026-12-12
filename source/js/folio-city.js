// A sheet of real articles. Each tower stays rigid as its local coordinate
// frame travels from a cylindrical bend into one of three separated sections.
const vertex = `#version 300 es
precision highp float;
layout(location=0) in vec3 origin;
layout(location=1) in vec3 local;
layout(location=2) in vec3 surface;
layout(location=3) in vec4 info;
uniform vec4 camera; // heading, pitch, bend (radians), separation
uniform vec4 frame;

uniform float atlas;
uniform float selected;
out vec2 uv;
out vec3 ink;
out vec3 attrs;
out float z;
flat out float number;
flat out float kind;
flat out float face;
const float start=2.1;
vec3 bend(vec3 p, vec3 offset,float layer) {
  float d=max(0.,p.x-start);
  float a=min(1.,d/5.)*camera.z;
  float radius=5./max(camera.z,.0001);
  float beyond=max(0.,d-5.);
  vec2 t=vec2(cos(a),sin(a));
  vec2 n=vec2(-t.y,t.x);
  vec2 spine=vec2(min(start,p.x)+radius*sin(a),radius*(1.-cos(a))) + t*beyond;
  vec2 section=spine+t*offset.x+n*(p.z+offset.z);
  vec3 q=vec3(section.x,p.y+offset.y,section.y);
  vec3 r=p+offset;
  r.x-=layer*8.1;
  r.y+=layer*.86;
  r.z+=layer*4.54;
  q=mix(q,r,camera.w);
  return q;
}
void main(){
  number=info.x;
  kind=info.y;
  face=surface.z;
  uv=surface.xy;
  float layer=info.z;
  vec3 anchor=origin;
  vec3 delta=local;
  float hit=float(number>=0. && abs(number-selected)<.25);
  if(kind>0.)delta.z+=.42*hit;
  // The backing is tessellated, while the columns have one tangent per lot.
  if(kind<=0.){anchor+=delta;delta=vec3(0.);}
  vec3 q=bend(anchor,delta,layer);
  q.z*=1.-.46*atlas;
  float c=cos(camera.x),s=sin(camera.x);
  float v=-s*q.x+c*q.y;
  float up=cos(camera.y)*q.z-sin(camera.y)*v;
  float depth=cos(camera.y)*v+sin(camera.y)*q.z;
  vec2 xy=vec2(c*q.x+s*q.y,up)-frame.xy;
  gl_Position=vec4(xy*frame.zw,-depth*.027,1.);
  z=local.z;
  attrs=vec3(info.w,hit,local.z+origin.z);

  ink=vec3(q.x,q.y,q.z);
}`

const fragment = `#version 300 es
precision highp float;
in vec2 uv;
in vec3 ink;
in vec3 attrs;
in float z;
flat in float number;
flat in float kind;
flat in float face;
uniform bool picking;
uniform bool dark;
uniform float light;
out vec4 frag;
void main(){
  if(picking){
    float id=number+1.;
    frag=vec4(mod(id,256.)/255.,floor(id/256.)/255.,0.,1.);
    return;
  }
  vec3 paper=dark?vec3(.32,.35,.33):vec3(.92,.895,.815);
  vec3 edge=dark?vec3(.07,.10,.105):vec3(.155,.222,.218);
  vec3 gold=dark?vec3(1.,.70,.36):vec3(.82,.405,.125);
  vec3 teal=dark?vec3(.46,.77,.76):vec3(.18,.455,.477);
  vec2 aa=max(fwidth(uv),vec2(.0001));
  vec2 dist=min(uv,1.-uv)/aa;
  float line=1.-smoothstep(.0,1.15,min(dist.x,dist.y));
  float h=attrs.x;
  float beam=exp(-pow(abs(ink.x*.5+ink.y*.68-light)*.68,2.));
  vec3 col;
  if(kind<=0.){
    col=face>3.?paper:mix(edge,paper,face<2.?.52:.22);
    if(kind<-.5)col=mix(edge,teal,.64);
    col=mix(col,edge,line*(face>3.?.12:.55));
  }else{
    float ochre=step(.89,h);
    vec3 roof=mix(mix(paper,teal,.21+.59*h),gold,ochre);
    if(h<.42)roof=mix(paper,vec3(.97,.91,.79),.42);
    if(face>3.){
      col=roof;
      float inset=min(dist.x,dist.y);
      col=mix(col,edge,.34*(1.-smoothstep(0.,.7,abs(inset-2.))));
    }else{
      float side=face<1.5?.23:.67;
      col=mix(edge,roof,side*(.52+.48*min(1.,z*1.45)));
      float band=abs(fract(z*3.2)-.5);
      float grille=smoothstep(.22,.47,band)*smoothstep(0.,.2,1.-fwidth(z)*3.);
      col=mix(col,edge,grille*.42);
      float window=step(.54,fract(uv.x*4.))*step(.54,fract(z*3.2));
      col=mix(col,roof,window*.29);
    }
    col=mix(col,edge,line*.69);
    col=mix(col,vec3(1.,.85,.52),beam*(face>3.?.42:.14));
    col=mix(col,face>3.?vec3(1.,.71,.27):gold,attrs.y*.95);
  }
  frag=vec4(col,1.);
}`

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
export function buildCity(canvas, posts, onPoint, onPick) {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' })
  if (!gl) return
  const program = gl.createProgram()
  for (const [type, text] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, text)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program))
  gl.useProgram(program)
  const uniform = (name) => gl.getUniformLocation(program, name)
  const u = Object.fromEntries(
    ['camera', 'frame', 'selected', 'dark', 'atlas', 'picking', 'light'].map((k) => [k, uniform(k)]),
  )
  const vertices = [],
    indices = []
  // Quads carry local texture coordinates so small windows and engraved
  // edges are resolved analytically, without thousands of DOM nodes.
  function block(x, y, z, w, d, h, index, kind, layer, tone) {
    const a = w / 2,
      b = d / 2
    const points = [
      [-a, -b, 0],
      [a, -b, 0],
      [a, b, 0],
      [-a, b, 0],
      [-a, -b, h],
      [a, -b, h],
      [a, b, h],
      [-a, b, h],
    ]
    const faces = [
      [0, 1, 5, 4],
      [2, 3, 7, 6],
      [1, 2, 6, 5],
      [3, 0, 4, 7],
      [4, 5, 6, 7],
    ]
    if (kind <= 0) faces.push([0, 1, 2, 3])
    for (const [face, ids] of faces.entries()) {
      const start = vertices.length / 13
      for (const [i, id] of ids.entries())
        vertices.push(
          x,
          y,
          z,
          ...points[id],
          i === 1 || i === 2 ? 1 : 0,
          i > 1 ? 1 : 0,
          face,
          index,
          kind,
          layer,
          tone,
        )
      indices.push(start, start + 1, start + 2, start, start + 2, start + 3)
    }
  }
  const cols = 27,
    rows = Math.ceil(posts.length / cols)
  // Newest first. A fixed number of columns keeps the three sheets aligned.
  for (let i = 0; i < cols; i++) {
    const layer = Math.floor(i / 9) - 1
    const x = i - 13
    block(x, 0, -0.25, 0.997, 15.4, 0.25, -1, 0, layer, 0)
    block(x, 0, -0.39, 0.997, 15.32, 0.12, -1, -1, layer, 0)
    block(x, 0, -0.6, 0.997, 15.18, 0.18, -1, 0, layer, 0)
    for (let j = 0; j < rows; j++) {
      const id = i * rows + j
      if (id >= posts.length) continue
      const post = posts[id]
      let n = 1
      for (const ch of post.url) n = Math.imul(n ^ ch.charCodeAt(0), 16777619)
      const tone = (n >>> 0) / 4294967296
      const ratio = 14.6 / rows
      const y = (j - (rows - 1) / 2) * ratio
      const w = 0.64 + ((n >>> 11) & 7) * 0.027
      const d = (0.62 + ((n >>> 8) & 7) * 0.032) * ratio
      const height =
        0.19 +
        Math.min(2.9, post.tags.length * 0.22 + post.title.length * 0.011) * (0.48 + tone * 0.84) +
        (tone > 0.936 ? 1.12 : 0)
      const h = height * (1 - 0.42 * Math.exp(-Math.pow((x - 5) / 2, 2)))
      block(x, y, 0, w, d, h, id, 1, layer, tone)
      if (tone > 0.63) block(x, y, h, w * 0.68, d * 0.68, 0.12 + tone * 0.22, id, 1, layer, tone)
    }
  }
  const mesh = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, mesh)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW)
  let offset = 0
  for (const [i, size] of [3, 3, 3, 4].entries()) {
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i, size, gl.FLOAT, false, 52, offset)
    offset += size * 4
  }
  const elements = gl.createBuffer()
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elements)
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(indices), gl.STATIC_DRAW)
  const count = indices.length
  vertices.length = indices.length = 0
  gl.enable(gl.DEPTH_TEST)
  gl.clearColor(0, 0, 0, 0)
  let aspect = 1,
    visible = false,
    last = 0,
    t = 0,
    raf = 0,
    mode = 0,
    scroll = 0,
    pause = false,
    selected = -1
  let frozen,
    drag = null,
    turn = 0,
    px = 0,
    py = 0,
    hover = 0
  let pose = [0.46, 0.64, 1.04, 0, 0],
    speed = [0, 0, 0, 0, 0]
  const media = matchMedia('(prefers-reduced-motion: reduce)')
  const isStill = () => pause
  function aim() {
    const shots = [
      [0.61, 0.48, 1.98, 0, 0],
      [0.81, 0.36, 0, 1, 0],
      [0.3, 1.11, 0.17, 0, 1],
    ]
    const target = shots[mode].slice()
    target[0] += turn
    if (!isStill()) {
      target[0] += px * 0.19 + 0.057 * Math.sin(t * 0.42) + scroll * 0.32
      target[1] += py * 0.1 + scroll * 0.14
      if (mode === 0) target[2] += 0.105 * Math.sin(t * 0.57) + scroll * 0.43
    }
    return target
  }

  // Match framing to the folded silhouette, independent of DPR or orientation.
  function fit([yaw, pitch, bend, split, plan]) {
    const c = Math.cos(yaw),
      s = Math.sin(yaw),
      a = Math.sin(pitch),
      b = Math.cos(pitch)
    let l = Infinity,
      r = -l,
      top = -l,
      bottom = l
    for (let i = 0; i < 27; i++) {
      const x = i - 13
      const d = Math.max(0, x - 2.1)
      const theta = Math.min(1, d / 5) * bend
      const rad = 5 / Math.max(0.0001, bend)
      const ca = Math.cos(theta),
        sa = Math.sin(theta),
        end = Math.max(0, d - 5)
      const u = Math.min(2.1, x) + rad * sa + ca * end
      const z = rad * (1 - ca) + sa * end
      const layer = Math.floor(i / 9) - 1
      for (const y of [-7.7, 7.7])
        for (const h of [-0.6, 2.65]) {
          const X = (u - sa * h) * (1 - split) + (x - layer * 8.1) * split
          const Y = y + layer * 0.86 * split
          const Z = ((z + ca * h) * (1 - split) + (h + layer * 4.54) * split) * (1 - 0.46 * plan)
          const x1 = c * X + s * Y,
            y1 = a * (s * X - c * Y) + b * Z
          l = Math.min(l, x1)
          r = Math.max(r, x1)
          top = Math.max(top, y1)
          bottom = Math.min(bottom, y1)
        }
    }
    const k = Math.min(1.92 / (r - l + 1), 1.9 / (top - bottom + 0.85) / aspect)
    gl.uniform4f(u.frame, (l + r) * 0.5, (top + bottom) * 0.5, k, k * aspect)
  }
  function paint(pick = false) {
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.uniform4fv(u.camera, pose.slice(0, 4))
    gl.uniform1f(u.atlas, pose[4])
    gl.uniform1f(u.selected, selected)
    gl.uniform1i(u.dark, document.documentElement.dataset.theme === 'dark')
    gl.uniform1i(u.picking, pick)
    gl.uniform1f(u.light, ((t * 2.4 + 14) % 38) - 19)
    fit(pose)
    gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 0)
  }
  function awake() {
    if (!raf) raf = requestAnimationFrame(tick)
  }
  function tick(now) {
    raf = 0
    if (
      !visible ||
      document.hidden ||
      document.documentElement.classList.contains('showing-arrival') ||
      document.querySelector('dialog[open]') ||
      gl.isContextLost()
    )
      return
    const still = isStill()
    // Rotate at display rate during a cut. Use a lighter clock while idle.
    if (!still && !drag && now - last < 31 && speed.every((s) => Math.abs(s) < 0.13)) {
      awake()
      return
    }
    const dt = Math.min(0.04, (now - last) / 1000)
    last = now
    if (!still) t += dt
    const target = still && frozen ? frozen : aim()
    // Exact critically damped response. Rapid reversals keep current velocity.
    const omega = drag ? 28 : 13
    for (let i = 0; i < pose.length; i++) {
      const delta = pose[i] - target[i]
      const e = Math.exp(-omega * dt)
      const w = speed[i] + omega * delta
      pose[i] = still ? target[i] : target[i] + (delta + w * dt) * e
      speed[i] = still ? 0 : (speed[i] - omega * w * dt) * e
    }
    paint()
    if (!still) awake()
  }
  function resize() {
    const scale = Math.min(devicePixelRatio, 2, 1200 / Math.max(1, canvas.clientWidth))
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale))
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale))
    aspect = canvas.width / canvas.height
    gl.viewport(0, 0, canvas.width, canvas.height)
    scrollUpdate()
    awake()
  }
  // A single unblended sample avoids averaging neighbouring IDs along
  // antialiased edges. Offset the viewport so the pointer covers this pixel.
  const pickBuffer = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, pickBuffer)
  for (const [type, attachment] of [
    [gl.RGBA8, gl.COLOR_ATTACHMENT0],
    [gl.DEPTH_COMPONENT16, gl.DEPTH_ATTACHMENT],
  ]) {
    const buffer = gl.createRenderbuffer()
    gl.bindRenderbuffer(gl.RENDERBUFFER, buffer)
    gl.renderbufferStorage(gl.RENDERBUFFER, type, 1, 1)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, buffer)
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  // Use an ID pass on settled pointer positions, never a readback in the
  // animation loop. The nearest visible facade owns its click.
  function hit(e) {
    const box = canvas.getBoundingClientRect()
    const x = Math.floor(((e.clientX - box.left) * canvas.width) / box.width)
    const y = canvas.height - 1 - Math.floor(((e.clientY - box.top) * canvas.height) / box.height)
    const p = new Uint8Array(4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, pickBuffer)
    gl.viewport(-x, -y, canvas.width, canvas.height)
    paint(true)
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, canvas.width, canvas.height)
    const id = p[0] + 256 * p[1] - 1
    selected = posts[id] ? id : -1
    paint()
    onPoint(selected)
    return selected
  }
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = (e.clientX - drag.x) / canvas.clientWidth
      frozen = null
      turn = clamp(drag.turn + dx * 1.9, -1.14, 1.14)
      if (Math.abs(dx) > 0.013) drag.moved = true
      awake()
      return
    }
    if (e.pointerType === 'touch') return
    px = e.offsetX / canvas.clientWidth - 0.5
    py = e.offsetY / canvas.clientHeight - 0.5
    clearTimeout(hover)
    hover = setTimeout(() => hit(e), 105)
  })
  canvas.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary) return
    clearTimeout(hover)
    drag = { x: e.clientX, turn, moved: false }
    canvas.setPointerCapture(e.pointerId)
  }
  canvas.onlostpointercapture = () => {
    drag = null
  }
  canvas.onpointerup = (e) => {
    if (drag && !drag.moved) {
      const id = hit(e)
      if (id >= 0) onPick(id)
    }
    drag = null
  }
  canvas.onpointerleave = () => {
    clearTimeout(hover)
    px = py = 0
    selected = -1
    onPoint(-1)
    awake()
  }
  function scrollUpdate() {
    scroll = clamp(scrollY / Math.max(1, innerHeight), 0, 1)
  }
  addEventListener('scroll', scrollUpdate, { passive: true })
  new ResizeObserver(resize).observe(canvas)
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    awake()
  }).observe(canvas)
  new MutationObserver(awake).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'class'],
  })
  media.addEventListener('change', awake)
  document.addEventListener('visibilitychange', awake)
  document.addEventListener('close', awake, true)
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault()
    canvas.closest('.city-view').hidden = true
    document.documentElement.classList.replace('has-city', 'folio-fallback')
  })

  return {
    shot(i) {
      mode = i
      turn = 0
      frozen = null
      awake()
    },
    pause(value) {
      frozen = value && last ? pose.slice() : null
      pause = value
      document.documentElement.toggleAttribute('data-motion-paused', value)
      awake()
    },
  }
}

// The archive railway. A station is a cross section of the viaduct, not a
// screen coordinate. Towers, track and train share the same moving frame.
const lots = 96
const steps = lots * 3
const tau = 2 * Math.PI
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
const wrap = (n, limit) => ((n % limit) + limit) % limit

// Re-sample by distance so that the smaller loops don't bunch up the buildings.
function byDistance(path) {
  const points = [],
    lengths = [0]
  let total = 0
  for (let i = 0; i <= steps * 6; i++) {
    const p = path(i / (steps * 6))
    const q = points.at(-1)
    if (q) {
      total += Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
      lengths.push(total)
    }
    points.push(p)
  }
  let j = 1
  return Array.from({ length: steps + 1 }, (_, i) => {
    const s = (total * i) / steps
    while (j < lengths.length - 1 && s > lengths[j]) j++
    const f = (s - lengths[j - 1]) / (lengths[j] - lengths[j - 1])
    return points[j].map((v, k) => points[j - 1][k] * (1 - f) + v * f)
  })
}

function geometry(posts) {
  const items = []
  // centre along / across / above, article, dimensions, material, ink
  function box(s, y, z, id, w, d, h, material, ink = 0) {
    items.push(s, y, z, id, w, d, h, material, ink)
  }
  for (let i = 0; i < steps; i++) {
    box(i, 0, -1.2, -1, 1, 5.8, 1.2, 0) // arcade
    box(i, 0, -1.34, -1, 1, 5.82, 0.15, -4) // lower string course
    box(i, 2.27, 0, -1, 1, 1.11, 0.12, -1) // sleepers
    for (const y of [1.98, 2.56]) box(i, y, 0.12, -1, 1, 0.075, 0.09, -2)
    box(i, -2.69, 0, -1, 1, 0.13, 0.21, -3)
  }
  const palette = {
    'AI Infrastructure': 0.67,
    'AI Agents': 0.91,
    'Cloud Native': 0.44,
    'Language Models': 0.12,
    Systems: 0.52,
    Other: 0.25,
  }
  for (let i = 0; i < lots; i++) {
    const start = Math.round((i * posts.length) / lots)
    const end = Math.round(((i + 1) * posts.length) / lots)
    const s = i * 3 + 1.5
    if (end === start) continue
    const pitch = 4.05 / (end - start)
    for (let id = start; id < end; id++) {
      const post = posts[id]
      let seed = 1
      for (const ch of post.url) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619)
      const mix = (seed >>> 0) / 4294967296
      const tone = (palette[post.group] ?? 0.32) + ((seed & 15) - 7) * 0.013
      const y = -2.5 + (id - start + 0.5) * pitch
      const w = 0.68 + ((seed >>> 11) & 7) * 0.03
      const d = (0.68 + ((seed >>> 8) & 7) * 0.031) * pitch
      const h =
        0.28 +
        Math.min(2.9, (post.tags.length * 0.22 + post.title.length * 0.012) * (0.45 + mix)) +
        (mix > 0.91 ? 1.2 : 0)
      box(s, y, 0, id, w, d, h, 1, tone)
      if (mix > 0.51) box(s, y, h, id, w * 0.72, d * 0.72, 0.26, 2, tone)
      if (mix > 0.91) {
        box(s, y, h + 0.26, id, w * 0.47, d * 0.47, 0.36, 2, tone)
        box(s, y, h + 0.62, id, 0.072, 0.065, 0.9, 3, tone)
      }
    }
  }
  // Four separately articulated carriages. The train uses absolute dimensions.
  for (let i = 0; i < 4; i++) {
    box(i, 2.27, 0.2, -1, 2.03, 0.81, 0.2, 4)
    box(i, 2.27, 0.4, -1, 2.18, 1.01, 0.88, 5)
    box(i, 2.27, 1.28, -1, 2.19, 1.035, 0.15, 6)
    box(i, 2.27, 1.43, -1, 1.28, 0.71, 0.08, 7)
  }
  return new Float32Array(items)
}

const vertex = `#version 300 es
precision highp float;
layout(location=0) in vec3 unit;
layout(location=1) in vec3 surface;
layout(location=2) in vec4 origin;
layout(location=3) in vec4 shape;
layout(location=4) in float tone;
uniform highp sampler2D path;
uniform vec4 camera; // cos, sin of angle and elevation
uniform vec4 frame;
uniform vec4 cars;
uniform float selected, passenger, relief;
out vec2 uv;
out float height;
out float shading;
out float along;
flat out float number;
flat out float kind;
flat out float face;
flat out float ink;
flat out float hit;
void main(){
  kind=shape.w;
  bool train=kind>=4.;
  number=train ? passenger : origin.w;
  face=surface.z;
  uv=surface.xy;
  ink=tone;
  float s=origin.x;
  if(train) s=cars[int(s)];
  if(kind<=0.) s+=unit.x+.5;
  int i=int(s);
  vec4 p=texelFetch(path,ivec2(0,i),0);
  vec4 dir=texelFetch(path,ivec2(1,i),0);
  if(fract(s)>0.){
    p=mix(p,texelFetch(path,ivec2(0,i+1),0),fract(s));
    dir=mix(dir,texelFetch(path,ivec2(1,i+1),0),fract(s));
  }
  vec2 tangent=normalize(dir.xy+vec2(.00001,0.));
  vec2 normal=vec2(-tangent.y,tangent.x);
  vec3 local=unit*shape.xyz;
  local.y+=origin.y;
  hit=float(number>=0. && abs(number-selected)<.1);
  if(kind<=0.) local.x=0.;
  else if(!train) local.x*=clamp(p.w-dir.w*local.y,.42,1.62);
  height=local.z+origin.z;
  vec3 q=vec3(p.xy+normal*local.y+tangent*local.x,p.z+local.x*dir.z);
  q.z+=height*(kind>0. && !train ? relief : 1.);
  if(kind>0. && !train) q.z+=hit*.66;
  float v=camera.y*q.x+camera.x*q.y;
  float up=camera.z*q.z+camera.w*v;
  float depth=camera.w*q.z-camera.z*v;
  vec2 xy=vec2(camera.x*q.x-camera.y*q.y,up)-frame.xy;
  gl_Position=vec4(xy*frame.zw,-depth*.029,1.);
  vec2 n=face<1.5 ? normal:tangent;
  if(face==0. || face==3.) n=-n;
  shading=clamp(.53+dot(n,vec2(-.81,-.59))*.36,.14,.91);
  along=s;
}`

const fragment = `#version 300 es
precision highp float;
in vec2 uv;
in float height;
in float shading;
in float along;
flat in float number;
flat in float kind;
flat in float face;
flat in float ink;
flat in float hit;
uniform bool picking, dark;
uniform float engine;
out vec4 frag;
void main(){
  bool roof=face==4.;
  bool side=face<2.;
  float arch=length(vec2((fract(along/4.8)-.5)*2.3,max(0.,height+1.02)*1.62));
  if(kind==0. && !roof && arch<1. && height<-.32) discard;
  if(picking){
    float id=number+1.;
    frag=vec4(mod(id,256.)/255.,floor(id/256.)/255.,0.,1.);
    return;
  }
  vec3 paper=dark?vec3(.82,.79,.68):vec3(1.,.961,.833);
  vec3 edge=dark?vec3(.035,.08,.08):vec3(.091,.162,.166);
  vec3 brass=dark?vec3(1.,.72,.33):vec3(.83,.46,.174);
  vec3 teal=dark?vec3(.24,.60,.60):vec3(.16,.43,.45);
  vec3 vermilion=vec3(.925,.176,.064);
  vec2 dist=min(uv,1.-uv)/max(fwidth(uv),vec2(.0001));
  float inset=min(dist.x,dist.y);
  float line=1.-smoothstep(.0,.92,inset);
  vec3 col;
  if(kind<=0.){
    if(kind==0.){
      col=roof?mix(paper,edge,.21):mix(edge,teal,shading*.56);
      if(side){
        if(height>-.19) col=mix(edge,paper,.36+.5*shading);
        else if(height>-.27 || height< -1.1) col=brass;
        else if(arch<1.2) col=mix(col,paper,.38);
      }
    } else if(kind== -1.) {
      col=mix(edge,paper,.14+.36*step(.45,fract(along*1.5)));
    } else if(kind== -4.) col=roof?mix(edge,teal,.38):mix(edge,brass,.52);
    else col=kind== -2.?paper:brass;
  }else if(kind>=4.){
    col=edge;
    if(kind==5.){
      col=vermilion*(.78+.22*shading);
      if(uv.y>.3 && uv.y<.82 && fract(uv.x*(side?5.:2.))>.14) col=mix(edge,paper,.14);
      if(uv.y>.15 && uv.y<.25) col=paper;
    }
    if(kind==6.) col=roof?mix(vermilion,brass,.18):edge;
    if(kind==7.) col=roof?mix(paper,edge,.1+.25*step(.72,fract(uv.x*5.))):brass;
    col=mix(col,edge,line*.36);
  }else{
    vec3 tile=ink>.815?mix(brass,vermilion,.14):mix(paper,teal,smoothstep(.18,.72,ink));
    if(ink<.22)tile=paper;
    if(kind==3.) col=edge;
    else if(roof){
      col=mix(tile,edge,.055+.13*(1.-smoothstep(.0,1.3,height)));
      col=mix(col,edge,.32*(1.-smoothstep(.0,.65,abs(inset-1.8))));
    }else{
      col=mix(edge,tile,shading*(.43+.45*smoothstep(.0,1.3,height)));
      float window=step(.42,fract(uv.x*3.))*step(.53,fract(height*3.2));
      col=mix(col,edge,.43*step(.78,fract(height*3.2)));
      col=mix(col,dark?vec3(1.,.795,.38):tile,window*(dark?.65:.37));
    }
    float dt=abs(along-engine);
    col=mix(col,vec3(1.,.81,.37),.42*(1.-smoothstep(0.,9.,dt)));
    col=mix(col,edge,line*.62);
    col=mix(col,roof?vec3(1.,.73,.14):vermilion,hit*.95);
  }
  frag=vec4(col,1.);
}`

export function buildCity(canvas, posts, onPoint, onPick, onPass, onDial) {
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
    ['camera', 'frame', 'selected', 'dark', 'relief', 'picking', 'engine', 'passenger', 'cars'].map((k) => [
      k,
      uniform(k),
    ]),
  )
  // One indexed cube per instance. No per-frame rebuilding of the city.
  const vertices = [],
    indices = []
  const corners = [
    [-0.5, -0.5, 0],
    [0.5, -0.5, 0],
    [0.5, 0.5, 0],
    [-0.5, 0.5, 0],
    [-0.5, -0.5, 1],
    [0.5, -0.5, 1],
    [0.5, 0.5, 1],
    [-0.5, 0.5, 1],
  ]
  const faces = [
    [0, 1, 5, 4],
    [2, 3, 7, 6],
    [1, 2, 6, 5],
    [3, 0, 4, 7],
    [4, 5, 6, 7],
    [0, 1, 2, 3],
  ]
  for (const [face, ids] of faces.entries()) {
    const start = vertices.length / 6
    for (const [i, id] of ids.entries())
      vertices.push(...corners[id], i === 1 || i === 2 ? 1 : 0, i > 1 ? 1 : 0, face)
    indices.push(start, start + 1, start + 2, start, start + 2, start + 3)
  }
  const instances = geometry(posts)
  function buffer(data, first, sizes) {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    let offset = 0
    const stride = sizes.reduce((a, b) => a + b) * 4
    for (const [i, size] of sizes.entries()) {
      gl.enableVertexAttribArray(i + first)
      gl.vertexAttribPointer(i + first, size, gl.FLOAT, false, stride, offset)
      if (first) gl.vertexAttribDivisor(i + first, 1)
      offset += size * 4
    }
  }
  buffer(new Float32Array(vertices), 0, [3, 3])
  buffer(instances, 2, [4, 4, 1])
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW)
  gl.enable(gl.DEPTH_TEST)
  gl.clearColor(0, 0, 0, 0)
  const rails = [
    byDistance((f) => {
      const x = Math.sin(tau * f),
        y = Math.cos(tau * f),
        k = 1 + 0.55 * y * y
      return [(16.7 * x) / k, (22 * x * y) / k, 3.35 * y]
    }),
    byDistance((f) => [
      -10.2 * Math.sin(2.42 * tau * f + 0.65),
      -8.5 * Math.cos(2.42 * tau * f + 0.65),
      17 * (f - 0.5),
    ]),
    byDistance((f) => [15 * Math.sin(tau * f), 15 * Math.cos(tau * f), 0]),
  ]
  // A two-texel frame holds position, local spacing, tangent, slope and
  // curvature. All parts meet exactly at the same joints in every shot.
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 2, steps + 1)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  const route = new Float32Array((steps + 1) * 8)
  const distance = new Float32Array(steps + 1)
  let previousCoil, previousDial
  function track(coil, dial) {
    if (coil === previousCoil && dial === previousDial) return
    previousCoil = coil
    previousDial = dial
    for (let j = 0; j <= steps; j++) {
      const k = j * 8
      for (let n = 0; n < 3; n++)
        route[k + n] = (1 - coil - dial) * rails[0][j][n] + coil * rails[1][j][n] + dial * rails[2][j][n]
    }
    for (let k = 0; k < route.length; k += 8) {
      const a = Math.max(0, k - 8),
        b = Math.min(steps * 8, k + 8)
      const dx = route[b] - route[a],
        dy = route[b + 1] - route[a + 1]
      const len = Math.max(0.001, Math.hypot(dx, dy))
      route[k + 3] = (len * 24) / (b - a)
      route[k + 4] = dx / len
      route[k + 5] = dy / len
      route[k + 6] = clamp((route[b + 2] - route[a + 2]) / len, -0.48, 0.48)
    }
    let px, py
    for (let k = 0; k < route.length; k += 8) {
      const a = Math.max(0, k - 8),
        b = Math.min(steps * 8, k + 8)
      route[k + 7] = ((route[a + 4] * route[b + 5] - route[a + 5] * route[b + 4]) * 24) / (b - a)
      const x = route[k] - 2.27 * route[k + 5],
        y = route[k + 1] + 2.27 * route[k + 4]
      if (k) distance[k / 8] = distance[k / 8 - 1] + Math.hypot(x - px, y - py)
      px = x
      py = y
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, steps + 1, gl.RGBA, gl.FLOAT, route)
  }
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
  // Heading, elevation, coil weight and dial weight. The remainder is the loop.
  const shots = [
    [-0.28, 0.765, 0, 0],
    [-0.13, 0.37, 1, 0],
    [0, Math.PI / 2, 0, 1],
  ]
  const pose = shots[0].slice(),
    speed = [0, 0, 0, 0]
  let progress = 0.369,
    pinned = -1,
    held = false
  function aim() {
    const target = shots[mode].slice()
    target[0] += turn
    if (!pause) {
      target[0] += px * 0.18 + 0.055 * Math.sin(t * 0.4) + scroll * 0.44
      if (mode !== 2) target[1] += py * 0.12 + 0.027 * Math.sin(t * 0.57) - scroll * 0.19
    }
    return target
  }
  // Use the actual outer edges and skyline as the camera's framing guides.
  function fit([yaw, pitch]) {
    const c = Math.cos(yaw),
      s = Math.sin(yaw),
      a = Math.sin(pitch),
      b = Math.cos(pitch)
    gl.uniform4f(u.camera, c, s, b, a)
    let l = Infinity,
      r = -l,
      top = -l,
      bottom = l
    for (let k = 0; k < route.length; k += 16) {
      const x = route[k],
        y = route[k + 1],
        z = route[k + 2]
      const dx = -route[k + 5] * 2.94,
        dy = route[k + 4] * 2.94
      const across = c * x - s * y,
        up = (s * x + c * y) * a + z * b
      const w = Math.abs(c * dx - s * dy),
        h = Math.abs(s * dx + c * dy) * a
      l = Math.min(l, across - w)
      r = Math.max(r, across + w)
      top = Math.max(top, up + h + 4.35 * b)
      bottom = Math.min(bottom, up - h - 1.24 * b)
    }
    const scale = Math.min(1.94 / (r - l), 1.91 / (top - bottom) / aspect)
    gl.uniform4f(u.frame, (l + r) * 0.5, (top + bottom) * 0.5, scale, scale * aspect)
  }
  const cars = new Float32Array(4)
  function carriageAt(d) {
    let lo = 0,
      hi = steps
    while (hi - lo > 1) {
      const mid = (hi + lo) >> 1
      if (distance[mid] < d) lo = mid
      else hi = mid
    }
    return lo + (d - distance[lo]) / Math.max(0.0001, distance[hi] - distance[lo])
  }
  let passenger = -1
  function paint(pick = false) {
    const coil = pose[2],
      dial = pose[3],
      loop = 1 - coil - dial
    track(coil, dial)
    // Keep the first carriage aligned to its article through a change of
    // topology. Place the trailers by distance along the outer rail.
    cars[0] = progress * steps
    const k = Math.min(steps - 1, Math.floor(cars[0]))
    const lead = distance[k] + (cars[0] - k) * (distance[k + 1] - distance[k])
    for (let i = 1; i < 4; i++) cars[i] = carriageAt(wrap(lead - 2.39 * i, distance[steps]))
    const id = Math.min(posts.length - 1, Math.floor(progress * posts.length))
    if (passenger !== id && !pick) {
      passenger = id
      onPass(id)
    }
    if (!pick) onDial(dial > 0.92 ? progress * tau - pose[0] : null)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    fit(pose)
    gl.uniform4fv(u.cars, cars)
    gl.uniform1f(u.passenger, id)
    gl.uniform1f(u.engine, cars[0])
    gl.uniform1f(u.relief, 1 - 0.64 * dial - 1.65 * (loop * coil + loop * dial + coil * dial))
    gl.uniform1f(u.selected, selected < 0 ? pinned : selected)
    gl.uniform1i(u.dark, document.documentElement.dataset.theme === 'dark')
    gl.uniform1i(u.picking, pick)
    gl.drawElementsInstanced(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0, instances.length / 9)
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
    const still = pause
    // Rotate at display rate during a cut. Use a lighter clock while idle.
    if (!still && !drag && now - last < 31 && speed.every((s) => Math.abs(s) < 0.13)) {
      awake()
      return
    }
    const dt = Math.min(0.04, (now - last) / 1000)
    last = now
    if (!still && !held && selected < 0) {
      t += dt
      progress = (progress + dt / 42) % 1
    }
    const target = still && frozen ? frozen : aim()
    // Exact critically damped response. Rapid reversals keep current velocity.
    const omega = drag ? 28 : 9
    for (let i = 0; i < pose.length; i++) {
      const delta = pose[i] - target[i]
      const e = Math.exp(-omega * dt)
      const w = speed[i] + omega * delta
      pose[i] = still ? target[i] : target[i] + (delta + w * dt) * e
      speed[i] = still ? 0 : (speed[i] - omega * w * dt) * e
      // Stop updating the path texture once the new track has settled,
      // even though the camera continues drifting on the other two axes.
      if (Math.abs(speed[i]) < 0.001 && Math.abs(pose[i] - target[i]) < 0.0001) {
        pose[i] = target[i]
        speed[i] = 0
      }
    }
    paint()
    if (!still && ((!held && selected < 0) || drag || speed.some((v) => Math.abs(v) > 0.001))) awake()
  }
  function resize() {
    const scale = Math.min(Math.max(1.4, devicePixelRatio), 2, 1200 / Math.max(1, canvas.clientWidth))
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
  let hoverX, hoverY
  function hit(e) {
    hoverX = e.clientX
    hoverY = e.clientY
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
    onPoint(selected, y < canvas.height * 0.38)
    awake()
    return selected
  }
  canvas.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = (e.clientX - drag.x) / canvas.clientWidth
      frozen = null
      turn = clamp(drag.turn + dx * 3.8, -Math.PI, Math.PI)
      if (Math.abs(dx) > 0.013 && !drag.moved) {
        drag.moved = true
        selected = -1
        onPoint(-1)
      }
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
    const sameSpot = Math.hypot(e.clientX - hoverX, e.clientY - hoverY) < 3
    drag = { x: e.clientX, turn, moved: false, id: sameSpot ? selected : -1 }
    canvas.setPointerCapture(e.pointerId)
  }
  canvas.onlostpointercapture = () => {
    drag = null
  }
  canvas.onpointerup = (e) => {
    if (drag && !drag.moved) {
      const id = drag.id >= 0 ? drag.id : hit(e)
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
    clearTimeout(hover)
    if (selected >= 0) {
      selected = -1
      onPoint(-1)
      awake()
    }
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
  document.addEventListener('visibilitychange', awake)
  document.addEventListener('close', awake, true)
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault()
    canvas.closest('.city-view').hidden = true
    document.documentElement.classList.replace('has-city', 'folio-fallback')
  })

  return {
    hold(value) {
      held = value
      awake()
    },
    seek(id) {
      progress = (id + 0.5) / posts.length
      pinned = id
      selected = -1
      awake()
    },
    shot(i) {
      mode = i
      turn = 0
      frozen = null
      awake()
    },
    pause(value) {
      frozen = value && last ? pose.slice() : null
      if (!value) pinned = -1
      pause = value
      document.documentElement.toggleAttribute('data-motion-paused', value)
      awake()
    },
  }
}

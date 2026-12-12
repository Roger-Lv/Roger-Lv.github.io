// Signal. One exposure of the original drawing and one of its sampled relief.
// The reference is a single image. The depth field is an artistic construction.
const surface = `#version 300 es
precision highp float;
out vec2 uv;
uniform vec2 fit;
void main() {
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  uv=vec2(p.x,1.-p.y);
  gl_Position=vec4((p*2.-1.)*fit,0.,1.);
}`
const exposure = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;
uniform sampler2D drawing;
uniform float time, reveal, sweep;
uniform vec2 gaze;

float glint(vec2 p, float r) {
  vec2 q=p/r;
  float f=length(q);
  if(f>1.)return 0.;
  // Specular reflection of a moving strip of light on a convex lens.
  vec3 n=vec3(q,sqrt(1.-f*f));
  vec3 h=normalize(vec3(gaze*.32+vec2(.1*sin(.9*time),-.13+.07*cos(time)),1.));
  return pow(max(0.,dot(n,h)),82.)+.16*exp(-5.*f*f);
}
void main(){
  if(any(lessThan(uv,vec2(0.)))||any(greaterThan(uv,vec2(1.)))) discard;
  vec3 grain=texture(drawing,uv).rgb;
  float eyes=glint(uv-vec2(.432,.373),.057)+glint(uv-vec2(.643,.409),.041);
  vec3 amber=vec3(1.,.37,.105);
  float light=.53+.34*sin(1.64*time)+.08*cos(time*2.9);
  float scan=uv.y+.052*(uv.x-.5)-sweep;
  float stripe=exp(-abs(scan)*530.);
  // Glancing light only appears on the etched highlights of the fractured edge.
  float edge=smoothstep(.56,.88,uv.x);
  float phase=uv.x*23.+uv.y*9.+time*1.25;
  float glimmer=pow(.5+.5*cos(phase),11.)*edge;
  vec3 film=grain*(.94+.08*sin(phase*.45)+glimmer*.61)+amber*eyes*light;
  film+=amber*grain.r*glimmer*.56;
  float cut=smoothstep(reveal-.045,reveal+.045,uv.y);
  film*=cut;
  film+=amber*(2.1*grain.r+.021)*(stripe+.27*exp(-abs(scan)*31.));
  film+=amber*(.03+grain.r*2.3)*exp(-abs(uv.y-reveal)*200.);
  color=vec4(film,1.);
}`
const relief = `#version 300 es
precision highp float;
uniform sampler2D drawing;
uniform vec2 fit, angle;
uniform float reveal, stepSize, cells, sweep;
out vec3 pigment;
float rise(vec2 v, vec2 r) {
  vec2 p=v/r;
  return sqrt(max(0.,1.-dot(p,p)));
}
mat2 rotate(float x){return mat2(cos(x),sin(x),-sin(x),cos(x));}
void main(){
  float id=float(gl_VertexID);
  vec2 uv=(vec2(mod(id,cells),floor(id/cells))+.5)/cells;
  float l=textureLod(drawing,uv,0.).r;
  if(uv.y>reveal+.02||l<.051) {
    gl_Position=vec4(2.,2.,2.,1.);
    gl_PointSize=1.;
    return;
  }
  vec2 p=uv-vec2(.49,.365);
  vec2 skull=p;
  skull.y-=.16*p.x;
  float dome=rise(skull+vec2(.015,.205),vec2(.265,.35));
  float face=rise(skull-vec2(.029,.025),vec2(.21,.156));
  float lens=max(rise(p+vec2(.058,-.008),vec2(.064,.057)),rise(p-vec2(.153,.044),vec2(.048,.05)));
  float tube=rise(p-vec2(.022,.344), vec2(.041,.242));
  float torso=rise(p-vec2(-.03,.483),vec2(.455,.263));
  float z=max(max(.21*dome,.157*face+.052*lens),max(.204*tube,.11*torso));
  vec3 pos=vec3(uv-.5,z+.027*l-.112);
  float k=smoothstep(.02,.39,reveal-uv.y);
  pos.xz=rotate(angle.x*k)*pos.xz;
  pos.yz=rotate(angle.y*k)*pos.yz;
  float perspective=1./(1.-pos.z*.62*k);
  gl_Position=vec4(2.*pos.xy*vec2(1.,-1.)*fit*perspective,-pos.z,1.);
  float front=exp(-abs(uv.y-reveal)*59.);
  float wave=exp(-abs(uv.y-sweep)*40.);
  gl_PointSize=max(1.,stepSize*(.51+.46*sqrt(l)+.3*front)*perspective);
  pigment=mix(vec3(1.,.98,.91),vec3(1.,.45,.15),clamp(.75*front+wave+.55*lens,0.,1.));
  pigment*=min(1.35,l*1.55)*(1.+.7*wave+front)*smoothstep(-.02,.02,reveal-uv.y);
}`
const phosphor = `#version 300 es
precision highp float;
in vec3 pigment;
out vec4 color;
void main(){
  color=vec4(pigment,1.);
}`

const $ = (selector) => document.querySelector(selector)
const canvas = $('#weave'),
  motion = $('.motion'),
  scan = $('button.scan')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
let playing = !reduced.matches
let signal = -1
let wake = () => {}

function optics(gl, image) {
  function pipeline(v, f) {
    const program = gl.createProgram()
    for (const [kind, code] of [
      [gl.VERTEX_SHADER, v],
      [gl.FRAGMENT_SHADER, f],
    ]) {
      const shader = gl.createShader(kind)
      gl.shaderSource(shader, code)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
      gl.attachShader(program, shader)
      gl.deleteShader(shader)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program))
    const loc = new Map()
    return (uniforms) => {
      gl.useProgram(program)
      for (const [name, value] of Object.entries(uniforms)) {
        if (!loc.has(name)) loc.set(name, gl.getUniformLocation(program, name))
        if (typeof value === 'number') gl.uniform1f(loc.get(name), value)
        else gl.uniform2fv(loc.get(name), value)
      }
    }
  }
  const still = pipeline(surface, exposure),
    cloud = pipeline(relief, phosphor)
  const tex = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image)
  const fit = [1, 1]
  let cells = 280,
    stepSize = 2
  return {
    resize() {
      const w = canvas.clientWidth,
        h = canvas.clientHeight
      const dpr = Math.min(devicePixelRatio, 1.85, Math.sqrt(1800000 / (w * h)))
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      gl.viewport(0, 0, canvas.width, canvas.height)
      const ratio = (w * image.naturalHeight) / h / image.naturalWidth
      fit[0] = Math.min(1, 1 / ratio)
      fit[1] = Math.min(1, ratio)
      cells = Math.min(350, Math.ceil(Math.min(w, h) / 2.24))
      stepSize = (canvas.width * fit[0]) / cells
    },
    draw(time, progress, x, y, yaw, pitch) {
      const reveal = -0.09 + 1.19 * progress * progress * (3 - 2 * progress)
      const sweep = signal >= 0 ? 0.055 + 0.89 * signal : ((time + 0.7) % 8) * 0.22 - 0.32
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      if (progress < 1) {
        gl.disable(gl.DEPTH_TEST)
        still({ time, fit, gaze: [x, y], sweep, reveal })
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      }
      if (progress > 0) {
        gl.enable(gl.DEPTH_TEST)
        cloud({ fit, angle: [yaw, pitch], reveal, stepSize, cells, sweep })
        gl.drawArrays(gl.POINTS, 0, cells * cells)
      }
      canvas.classList.add('ready')
    },
  }
}
async function portrait() {
  const image = $('.art img')
  canvas.tabIndex = -1
  await image.decode()
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    powerPreference: 'low-power',
  })
  if (!gl) {
    canvas.hidden = true
    return
  }
  let view = optics(gl, image)
  canvas.tabIndex = 0
  let time = 0,
    last = 0,
    id = 0,
    visible = false,
    progress = 0,
    scanning = false
  let x = 0,
    y = 0,
    tx = 0,
    ty = 0,
    yaw = 0,
    pitch = 0,
    offset = 0,
    drag = null,
    slow = 0
  function animate(now) {
    id = 0
    if (!visible || document.hidden || gl.isContextLost() || $('dialog[open]')) return
    const elapsed = now - last
    const moving = progress !== Number(scanning) || drag
    if (!last || !playing || moving || elapsed >= (slow > 12 ? 49 : 32)) {
      const dt = last ? Math.min(0.07, elapsed / 1000) : 0
      if (playing && last && elapsed > 48 && elapsed < 130) slow++
      last = now
      const ease = playing ? 1 - Math.exp(-7 * dt) : 1
      if (playing) time += dt
      if (playing) progress = Math.max(0, Math.min(1, progress + (scanning ? 1 : -1) * dt * 0.94))
      x += (tx - x) * ease
      y += (ty - y) * ease
      yaw += (offset + 0.36 * x + 0.22 * Math.sin(time * 0.65) - yaw) * ease
      pitch += (y * 0.25 + 0.073 * Math.cos(time * 0.5) - pitch) * ease
      view.draw(time, progress, x, y, yaw, pitch)
    }
    if (playing) wake()
  }
  wake = () => {
    if (!id) id = requestAnimationFrame(animate)
  }
  function sync() {
    motion.dataset.paused = String(!playing)
    motion.setAttribute('aria-label', playing ? '暂停动画' : '播放动画')
    last = 0
    wake()
  }
  function resize() {
    view.resize()
    sync()
  }
  function toggle() {
    scanning = !scanning
    if (!playing) progress = Number(scanning)
    for (const el of [scan, canvas]) el.setAttribute('aria-pressed', String(scanning))
    scan.querySelector('span').textContent = scanning ? 'Return' : 'Scan'
    offset = 0
    wake()
  }
  motion.onclick = () => {
    playing = !playing
    sync()
  }
  scan.onclick = toggle
  canvas.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      toggle()
    }
    if (e.key === 'Escape' && scanning) toggle()
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      if (!scanning) toggle()
      offset += e.key === 'ArrowRight' ? 0.18 : -0.18
      wake()
    }
  }
  canvas.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary) return
    canvas.setPointerCapture(e.pointerId)
    drag = { x: e.clientX, y: e.clientY, offset, moved: false }
  }
  canvas.onpointermove = (e) => {
    if (!e.isPrimary) return
    const box = canvas.getBoundingClientRect()
    if (!playing && !drag) return
    tx = Math.max(-1, Math.min(1, (2 * (e.clientX - box.left)) / box.width - 1))
    ty = Math.max(-1, Math.min(1, (2 * (e.clientY - box.top)) / box.height - 1))
    if (drag) {
      const dx = e.clientX - drag.x
      if (Math.abs(dx) > 6) drag.moved = true
      if (drag.moved) {
        if (!scanning) toggle()
        offset = drag.offset + (dx / box.width) * 3.2
      }
    }
    wake()
  }
  canvas.onpointerup = (e) => {
    if (drag && e.isPrimary && !drag.moved) toggle()
    drag = null
  }
  canvas.onlostpointercapture = () => {
    drag = null
  }
  canvas.onpointerleave = () => {
    if (playing && !drag) tx = ty = 0
  }
  reduced.addEventListener('change', () => {
    playing = !reduced.matches
    if (reduced.matches) progress = Number(scanning)
    sync()
  })
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault()
    canvas.classList.remove('ready')
    canvas.tabIndex = -1
    scan.hidden = motion.hidden = true
  })
  canvas.addEventListener('webglcontextrestored', () => {
    view = optics(gl, image)
    canvas.tabIndex = 0
    scan.hidden = motion.hidden = false
    resize()
  })
  document.addEventListener('visibilitychange', sync)
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    sync()
  }).observe(canvas)
  new ResizeObserver(resize).observe(canvas)
  for (const d of document.querySelectorAll('dialog'))
    new MutationObserver(sync).observe(d, { attributes: true, attributeFilter: ['open'] })
  scan.hidden = motion.hidden = false
  resize()
}

// One sample per real post, newest first. The lens and the tape still work
// independently when either WebGL or the article catalogue is unavailable.
function receiver({ posts }) {
  if (!posts.length) return
  const tape = $('.tape'),
    picker = $('.picker'),
    count = posts.length
  let chosen = -1
  function select(i) {
    chosen = i
    const p = posts[i]
    picker.hidden = !p
    signal = p ? (i + 0.5) / count : -1
    tape.querySelector('[aria-current]')?.removeAttribute('aria-current')
    tape.setAttribute('aria-valuenow', String(p ? i + 1 : 1))
    if (p) {
      $('.pick-title').textContent = p.title
      $('.pick-title').href = p.url
      $('.pick-map').href = '/atlas/?post=' + encodeURIComponent(p.url)
      $('.notes').textContent = p.date
      tape.setAttribute('aria-valuetext', p.title)
      tape.children[i].setAttribute('aria-current', 'true')
    } else {
      $('.notes').textContent = 'Drag to tune'
      tape.removeAttribute('aria-valuetext')
    }
    wake()
  }
  const step = (d) => select(chosen < 0 ? (d > 0 ? 0 : count - 1) : (chosen + d + count) % count)
  $('.prev').onclick = () => step(-1)
  $('.forward').onclick = () => step(1)
  $('.picker button').onclick = () => {
    select(-1)
    tape.focus({ preventScroll: true })
  }
  const bars = document.createDocumentFragment()
  for (const p of posts) {
    const bar = document.createElement('i')
    bar.style.height = Math.min(42, 3 + 1.8 * p.tags.length + 0.21 * p.title.length) + 'px'
    bars.append(bar)
  }
  tape.replaceChildren(bars)
  function scrub(e) {
    const box = tape.getBoundingClientRect()
    const i = Math.min(count - 1, Math.max(0, Math.floor((count * (e.clientX - box.left)) / box.width)))
    if (i !== chosen) select(i)
  }
  tape.onpointerdown = (e) => {
    if (e.button === 0) {
      tape.setPointerCapture(e.pointerId)
      scrub(e)
    }
  }
  tape.onpointermove = (e) => {
    if (tape.hasPointerCapture(e.pointerId)) scrub(e)
  }
  tape.onkeydown = (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      step(e.key === 'ArrowLeft' ? -1 : 1)
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      select(e.key === 'Home' ? 0 : count - 1)
    }
    if (e.key === 'Enter') location.assign(posts[Math.max(0, chosen)].url)
    if (e.key === 'Escape') select(-1)
  }
  $('.strands').hidden = false
}
portrait().catch((error) => {
  canvas.hidden = true
  console.warn('Static portrait', error.message)
})
fetch('/atlas/posts.json')
  .then((r) => r.json())
  .then(receiver)
  .catch(() => {})

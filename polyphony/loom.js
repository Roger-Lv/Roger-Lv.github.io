const vertex = `#version 300 es
precision highp float;
in vec4 data;
uniform float time, focus, strength, pass, daylight, chosen;
uniform vec2 tilt, ratio, center;
out vec3 pigment;
out float edge;
const float tau=6.283185307;
const float steps=288.;
vec3 point(float a,float u,float group,float salt) {
  float phi=group*1.0472;
  float wave=sin(.22*time+phi);
  float alpha=3.*a+u*1.84+wave*.22+group*.069;
  float rot=2.*a+u*.35+.119*sin(4.*a+phi*.64+time*.12);
  float radius=.25+.108*cos(alpha)+.06*u+.014*cos(8.*a+phi);
  float e=.2*strength*sin(phi+.7*time);
  vec3 p=vec3(radius*cos(rot),radius*sin(rot),.169*sin(alpha+e)+.092*u);
  float fray=.003+.009*pow(abs(u)*2.,4.);
  p+=fray*vec3(cos(4.*a+salt),sin(5.*a+salt),cos(6.*a+salt));
  float h=.31+.22*sin(time*.12)+tilt.x;
  float v=.64+.24*cos(time*.15)+tilt.y;
  p.xz=mat2(cos(h),sin(h),-sin(h),cos(h))*p.xz;
  p.yz=mat2(cos(v),sin(v),-sin(v),cos(v))*p.yz;
  p.xy=vec2(p.x*1.08,p.y*.91+p.x*.34);
  return p;
}
void main(){
  float u=data.x-.5,group=data.y,salt=data.z;
  float a=floor(float(gl_VertexID)/2.)*(tau/steps);
  edge=mod(float(gl_VertexID),2.)*2.-1.;
  vec3 p=point(a,u,group,salt);
  vec3 q=point(a+.002,u,group,salt);
  vec2 normal=normalize(vec2(p.y-q.y,q.x-p.x));
  float lit=.5+.5*sin(3.*a+u*2.+time*.21+group*.25);
  float glint=pow(.5+.5*cos(a*4.-time*.64+salt),38.);
  float selected=1.-smoothstep(.0,.82,abs(focus-group));
  float lead=float(gl_InstanceID)==chosen?1.:0.;
  float width=mix(.00056+.00048*glint+.0003*data.w,.006,pass)+.00135*lead;
  if(pass<0.)width=.003;
  gl_Position=vec4(center+ratio*(p.xy+normal*width*edge),0.,1.);
  float heat=smoothstep(-.155,.162,p.y+.13*sin(a*3.+group*.19)+p.x*.3);
  vec3 cool=mix(vec3(.064,.16,.46),vec3(.37,.59,.9),lit);
  vec3 flame=mix(vec3(.97,.082,.022),vec3(1.,.45,.158),lit);
  vec3 tint=mix(cool,flame,heat);
  float facing=abs(dot(normal,vec2(.86,.51)));
  float shine=pow(facing,12.)*smoothstep(-.12,.24,p.z);
  float opacity=(.065+.24*data.w)*(.7+glint*.95)*(.89+p.z*1.75);
  pigment=mix(tint,vec3(1.,.88,.71),.41*shine)*opacity*(.84+shine);
  pigment*=mix(1.,.105+3.2*selected,strength);
  pigment+=lead*vec3(.82,.82,.78);
  pigment*=mix(1.,.036,pass);
  // Encode the article index for a single-pixel picking pass.
  if(pass<0.){
    float id=float(gl_InstanceID+1);
    pigment=vec3(mod(id,256.),floor(id/256.),255.)/255.;
    edge=0.;
  }
}`
const fragment = `#version 300 es
precision highp float;
in vec3 pigment;
in float edge;
out vec4 color;
uniform float daylight;
void main(){
  float mask=1.-smoothstep(.03,1.,abs(edge));
  vec3 ink=mix(pigment,(vec3(dot(pigment,vec3(1.08,.68,.98)))-pigment*.84)*.94,daylight);
  color=vec4(ink*mask,0.);
}`
export function weave(canvas, posts, groups) {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: true,
    depth: false,
    powerPreference: 'low-power',
  })
  if (!gl) return
  const program = gl.createProgram()
  for (const [kind, code] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(kind)
    gl.shaderSource(shader, code)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program))
  gl.useProgram(program)
  const uniforms = new Map()
  function loc(k) {
    if (!uniforms.has(k)) uniforms.set(k, gl.getUniformLocation(program, k))
    return uniforms.get(k)
  }
  const attrib = gl.getAttribLocation(program, 'data')
  const data = posts.flatMap((p, i) => [
    i / posts.length,
    groups.indexOf(p.group),
    p.xy[0] * 0.01,
    (p.xy[1] + 1000) / 2000,
  ])
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(attrib)
  gl.vertexAttribPointer(attrib, 4, gl.FLOAT, false, 0, 0)
  gl.vertexAttribDivisor(attrib, 1)
  gl.enable(gl.BLEND)
  gl.blendFunc(gl.ONE, gl.ONE)
  let t = 0,
    last = 0,
    focus = -1,
    strength = 0,
    x = 0,
    y = 0,
    tx = 0,
    ty = 0,
    velocity = 0
  let raf = 0,
    visible = false,
    chosen = -1,
    drag = null,
    slow = 0,
    interval = 1000 / 48
  const reduce = matchMedia('(prefers-reduced-motion:reduce)')
  const $ = (selector) => document.querySelector(selector)
  const pause = $('.motion'),
    picker = $('.picker'),
    tape = $('.tape')
  let playing = !reduce.matches
  const light = () => document.documentElement.dataset.theme === 'light'
  function render(picking = false) {
    const day = !picking && light()
    gl.uniform1f(loc('time'), t)
    gl.uniform2f(loc('tilt'), x, y)
    gl.uniform1f(loc('focus'), focus)
    gl.uniform1f(loc('strength'), strength)
    gl.uniform1f(loc('chosen'), chosen)
    gl.uniform1f(loc('daylight'), Number(day))
    if (day) gl.clearColor(247 / 255, 247 / 255, 249 / 255, 1)
    else gl.clearColor(8 / 255, 9 / 255, 16 / 255, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    if (picking) gl.disable(gl.BLEND)
    else gl.enable(gl.BLEND)
    gl.blendEquation(day ? gl.FUNC_REVERSE_SUBTRACT : gl.FUNC_ADD)
    for (const pass of picking ? [-1] : slow > 16 ? [0] : [1, 0]) {
      gl.uniform1f(loc('pass'), pass)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 578, posts.length)
    }
    canvas.classList.add('ready')
  }
  function paint(now) {
    raf = 0
    if (!visible || canvas.hidden || document.hidden || gl.isContextLost()) return
    const elapsed = last ? now - last : 0
    if (!playing || !last || elapsed >= interval - 1 || drag) {
      const dt = playing ? Math.min(0.066, elapsed * 0.001) : 0
      if (playing && elapsed > 42 && elapsed < 150 && slow <= 16 && ++slow > 16) interval = 1000 / 24
      last = now
      t += dt
      tx += velocity * dt
      velocity *= Math.exp(-dt * 4.4)
      const ease = playing ? 1 - Math.exp(-dt * (drag ? 24 : 7)) : 1
      x += (tx - x) * ease
      y += (ty - y) * ease
      strength += ((focus < 0 ? 0 : 1) - strength) * ease
      render()
    }
    if (playing) wake()
  }
  function wake() {
    if (!raf) raf = requestAnimationFrame(paint)
  }
  function sync() {
    last = 0
    pause.setAttribute('aria-label', playing ? '暂停动画' : '播放动画')
    pause.dataset.paused = String(!playing)
    wake()
  }
  function resize() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight,
      dpr = Math.min(w < 720 ? 1.6 : 1.75, devicePixelRatio)
    canvas.width = w * dpr
    canvas.height = h * dpr
    gl.viewport(0, 0, canvas.width, canvas.height)
    const compact = matchMedia('(max-width:720px)').matches
    const R = compact ? Math.min(w * 1.115, h * 1.24) : Math.min(w * 0.707, h * 1.19)
    gl.uniform2f(loc('ratio'), (R * 2) / w, (R * 2) / h)
    gl.uniform2f(loc('center'), compact ? 0 : 0.335, compact ? 0 : -0.015)
    wake()
  }
  new ResizeObserver(resize).observe(canvas)
  new IntersectionObserver(([item]) => {
    visible = item.isIntersecting
    sync()
  }).observe(canvas)
  new MutationObserver(wake).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  })
  document.addEventListener('visibilitychange', sync)
  reduce.addEventListener('change', () => {
    playing = !reduce.matches
    velocity = 0
    sync()
  })
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault()
    canvas.classList.remove('ready')
    $('.conductor').hidden = true
  })
  // The cover and normal text links remain available after a context loss.
  canvas.addEventListener(
    'webglcontextrestored',
    () => {
      visible = false
      canvas.hidden = true
    },
    { once: true },
  )
  pause.onclick = () => {
    playing = !playing
    velocity = 0
    sync()
  }
  function select(i) {
    chosen = i
    const p = posts[i]
    focus = p ? groups.indexOf(p.group) : -1
    picker.hidden = !p
    if (p) {
      $('.pick-title').textContent = p.title
      $('.pick-title').href = p.url
      $('.pick-map').href = '/atlas/?post=' + encodeURIComponent(p.url)
      $('.notes').textContent = p.group + ' · ' + p.date
    } else $('.notes').textContent = posts.length + ' articles · Drag to rotate'
    tape.querySelector('[aria-current]')?.removeAttribute('aria-current')
    if (p) tape.children[i].setAttribute('aria-current', 'true')
    wake()
  }
  const step = (delta) =>
    select(
      chosen < 0 ? (delta > 0 ? 0 : posts.length - 1) : (chosen + delta + posts.length) % posts.length,
    )
  $('.prev').onclick = () => step(-1)
  $('.forward').onclick = () => step(1)
  $('.picker button').onclick = () => select(-1)
  for (const p of posts) {
    const bar = document.createElement('i')
    bar.style.height = Math.min(36, 5 + 3.1 * p.tags.length) + 'px'
    bar.dataset.group = groups.indexOf(p.group)
    tape.append(bar)
  }
  const scrub = (e) => {
    const box = tape.getBoundingClientRect()
    select(
      Math.max(
        0,
        Math.min(posts.length - 1, Math.floor(((e.clientX - box.left) * posts.length) / box.width)),
      ),
    )
  }
  tape.onpointerdown = (e) => {
    tape.setPointerCapture(e.pointerId)
    scrub(e)
  }
  tape.onpointermove = (e) => {
    if (tape.hasPointerCapture(e.pointerId)) scrub(e)
  }
  function keys(e) {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      step(e.key === 'ArrowRight' ? 1 : -1)
    }
    if (e.key === 'Enter' && chosen >= 0) location.assign(posts[chosen].url)
    if (e.key === 'Escape') select(-1)
    if (e.key === ' ') {
      e.preventDefault()
      pause.click()
    }
  }
  canvas.onkeydown = tape.onkeydown = keys
  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return
    canvas.setPointerCapture(e.pointerId)
    velocity = 0
    drag = { id: e.pointerId, px: e.clientX, py: e.clientY, tx, ty, time: e.timeStamp, moved: false }
  }
  canvas.onpointermove = (e) => {
    if (drag?.id !== e.pointerId) return
    const dx = e.clientX - drag.px,
      dy = e.clientY - drag.py
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true
    const angle = drag.tx + (dx / canvas.clientWidth) * 4.1
    velocity = Math.min(2, Math.max(-2, ((angle - tx) * 1000) / Math.max(10, e.timeStamp - drag.time)))
    drag.time = e.timeStamp
    tx = angle
    ty = Math.min(0.68, Math.max(-0.85, drag.ty + (dy / canvas.clientHeight) * 2))
    wake()
  }
  canvas.onpointerup = (e) => {
    if (drag?.id !== e.pointerId) return
    if (!drag.moved) {
      const pixel = new Uint8Array(4)
      render(true)
      gl.readPixels(
        Math.floor((e.offsetX * canvas.width) / canvas.clientWidth),
        Math.floor((1 - e.offsetY / canvas.clientHeight) * canvas.height),
        1,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pixel,
      )
      select(pixel[2] === 255 ? pixel[0] + pixel[1] * 256 - 1 : -1)
      render()
    }
    drag = null
  }
  canvas.onlostpointercapture = () => {
    drag = null
  }
  $('.conductor').hidden = false
  resize()
  sync()
}
const canvas = document.querySelector('#weave')
if (canvas)
  fetch('/atlas/posts.json')
    .then((r) => r.json())
    .then((data) => weave(canvas, data.posts, data.groups))
    .catch(() => canvas.classList.remove('ready'))

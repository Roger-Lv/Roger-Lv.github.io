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
  float rot=2.*a+u*.36+.092*sin(4.*a+phi*.21+time*.12);
  float radius=.24+.106*cos(alpha)+.057*u+.027*cos(5.*a+u*3.);
  float e=.2*strength*sin(phi+.7*time);
  vec3 p=vec3(radius*cos(rot),radius*sin(rot),.169*sin(alpha+e)+.092*u);
  float fray=.003+.009*pow(abs(u)*2.,4.);
  p+=fray*vec3(cos(4.*a+salt),sin(5.*a+salt),cos(6.*a+salt));
  float h=.16+.22*sin(time*.12)+tilt.x;
  float v=.64+.24*cos(time*.15)+tilt.y;
  p.xz=mat2(cos(h),sin(h),-sin(h),cos(h))*p.xz;
  p.yz=mat2(cos(v),sin(v),-sin(v),cos(v))*p.yz;
  p.xy=vec2(p.x*1.08,p.y*.99+p.x*.395);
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
  pigment*=mix(1.,.027,pass);
}`
const fragment = `#version 300 es
precision highp float;
in vec3 pigment;
in float edge;
out vec4 color;
uniform float daylight;
void main(){
  float mask=1.-smoothstep(.03,1.,abs(edge));
  vec3 ink=mix(pigment,(vec3(dot(pigment,vec3(.78,.67,.82)))-pigment*.84)*.94,daylight);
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
  const loc = (k) => gl.getUniformLocation(program, k)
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
    ty = 0
  new ResizeObserver(() => {
    const w = canvas.clientWidth,
      h = canvas.clientHeight,
      dpr = Math.min(1.6, devicePixelRatio)
    canvas.width = w * dpr
    canvas.height = h * dpr
    gl.viewport(0, 0, canvas.width, canvas.height)
    const R = Math.min(w * 0.72, h * 1.13)
    gl.uniform2f(loc('ratio'), (R * 2) / w, (R * 2) / h)
    gl.uniform2f(loc('center'), 0.34, 0)
  }).observe(canvas)
  function paint(now) {
    t += Math.min(0.05, (now - last) / 1000)
    last = now
    x += (tx - x) * 0.065
    y += (ty - y) * 0.065
    strength += ((focus < 0 ? 0 : 1) - strength) * 0.05
    gl.uniform1f(loc('time'), t)
    gl.uniform2f(loc('tilt'), x, y)
    gl.uniform1f(loc('focus'), focus)
    gl.uniform1f(loc('strength'), strength)
    gl.clearColor(0.031, 0.035, 0.067, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    for (const pass of [1, 0]) {
      gl.uniform1f(loc('pass'), pass)
      gl.uniform1f(loc('chosen'), -1)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 578, posts.length)
    }
    requestAnimationFrame(paint)
  }
  requestAnimationFrame(paint)
  canvas.onpointermove = (e) => {
    tx = e.offsetX / canvas.clientWidth - 0.5
    ty = e.offsetY / canvas.clientHeight - 0.5
  }
  return {
    select: (i) => {
      focus = i
    },
  }
}

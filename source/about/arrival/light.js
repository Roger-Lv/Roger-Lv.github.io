// The relief and lens positions come from the Signal scan in
// codex/rebirth (polyphony/loom.js). All coordinates below are in units
// of viewport height, with the origin at the top left.
const scene = `#version 300 es
precision highp float;
uniform float phase, time, aspect, size, pixelHeight;
uniform vec2 gaze, center;
uniform vec4 source;
const float TAU=6.28318530718;
mat2 turn(float a){return mat2(cos(a),sin(a),-sin(a),cos(a));}
float sat(float n){return clamp(n,0.,1.);}
float sq(float x){return x*x;}
float rand(vec2 x){
  vec3 p=fract(vec3(x.xyx)*vec3(.1031,.103,.0973));
  p+=dot(p,p.yzx+33.33);
  return fract((p.x+p.y)*p.z);
}
vec4 screen(vec2 p,float z) {
  return vec4(p.x*2./aspect-1.,1.-2.*p.y,z,1.);
}
`

const quad = `#version 300 es
out vec2 coord;
void main(){
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  coord=vec2(p.x,1.-p.y);
  gl_Position=vec4(2.*p-1.,0.,1.);
}`

const landscape =
  scene +
  `
in vec2 coord;
out vec4 outColor;
uniform sampler2D city, noiseMap;

float curl(vec2 p) {
  float a=.52, sum=0.;
  for(int i=0;i<5;i++){
    sum+=a*texture(noiseMap,p/256.).r;
    p=mat2(1.78,1.12,-1.12,1.78)*p+vec2(1.3,-2.1); a*=.5;
  }
  return sum;
}

// Advect the fine ridges through a slower upstream field. Bands with a
// high temperature sharpen to white, cooler edges decay through red.
vec3 combustion(vec2 p,float height,float speed){
  vec2 q=p*vec2(7.5,3.7);
  q.y+=time*speed;
  float turbulence=curl(q*.65);
  q.x+=1.85*(turbulence-.5)+.34*sin(q.y*1.72+time);
  float f=curl(q*vec2(1.55,.96)+turbulence*1.65);
  float flame=sat((f-.52)*3.15+.63-height*1.35);
  float crest=pow(max(0.,1.-abs(f-.50)*7.4),4.)*sat(1.2-height*1.5);
  float hot=flame*flame;
  return vec3(1.67*hot+.21*crest,.47*hot*flame+.045*crest,.065*hot*hot);
}
void main() {
  vec2 p=vec2(coord.x*aspect,coord.y);
  vec2 q=(p-center)/size;
  bool tall=aspect<=1.;
  // Let the paper darken through a wide band of warm shadow. The nearest
  // pixels start first, without a bright shock front or a hard circular edge.
  float edge=length((p-source.xy)/vec2(aspect,1.));
  float dusk=phase-.18*smoothstep(.0,1.05,edge);
  float cover=smoothstep(.0,.39,dusk);
  if(cover<.001){outColor=vec4(0.);return;}
  float ignite=smoothstep(.28,.86,phase);
  vec2 view=(p-vec2(aspect*(tall?.5:.54),tall?.41:.56))
     /vec2(1.777,1.)/max(aspect/1.777,1.);
  view*=.93+.065*ignite;
  vec2 uv=view+.5+gaze*.008;
  vec3 horizon=texture(city,uv).rgb;
  float light=dot(horizon,vec3(.3,.54,.16));
  vec3 c=mix(horizon*vec3(.76,.56,.55),vec3(.035,.081,.155)*light,.18);
  c+=vec3(.002,.004,.012);
  float underTitle=tall?smoothstep(.56,.82,p.y):
    (1.-smoothstep(.24,.51,coord.x))*(1.-smoothstep(.12,.45,abs(p.y-.5)));
  c*=1.-.8*underTitle;

  // Black out the silhouette behind the sampled head, without a rectangular
  // seam in the sky. The corona and fine split rings are behind the relief.
  vec2 halo=q-vec2(.018,-.13);
  float r=length(halo);
  float theta=atan(halo.y,halo.x);
  float around=1.-smoothstep(.24,.51,r);
  float chest=1.-smoothstep(.08,.31,abs(q.x)+.7*max(0.,.12-q.y));
  c*=1.-.98*max(around,chest);
  float radius=.367+.016*sin(time*.78)+.10*(1.-ignite);
  float d=r-radius;
  float flicker=.55+.24*sin(theta*7.+time*.5)+.22*cos(theta*3.-time*.7);
  float corona=exp(-abs(d)*20.)*(.43+.28*flicker)+exp(-abs(d)*370.);
  float rim=smoothstep(.24,.37,r)*(1.-smoothstep(.4,.49,r));
  if(rim>0.){
    float f=curl(vec2(theta*4.+time*.32,d*26.-time*1.48));
    corona+=sq(f)*rim*2.3;
    corona+=.38*exp(-abs(d-.0038)*780.)+.19*exp(-abs(d-.018)*690.);
  }
  vec3 flare=mix(vec3(.12,.59,1.),vec3(1.,.246,.036),smoothstep(-.84,.02,cos(theta*1.7)));
  c+=corona*flare*flicker*ignite*.98;
  // Chromatic fan of laser light grazing the two edges of the aperture.
  float ray=exp(-abs(q.y+.17+.33*q.x)*800.);
  c+=vec3(.38,.09,.018)*ray*rim*ignite;
  float heat=tall?(.555-p.y)*3.8:(1.0-p.y)*1.81;
  heat+=(tall?.39:.52)*exp(-sq(q.x*3.1));
  heat+=.25*sin(p.x*6.+time*.21)+.09*cos(p.x*12.);
  if(tall)heat-=.28*smoothstep(.06,.36,abs(q.x));
  if(heat<1.52 && (!tall||p.y<.78)) {
    float fade=tall?1.-smoothstep(.53,.72,p.y):1.;
    float base=tall?.59:1.;
    vec3 fire=combustion(p,heat,1.77);
    fire+=.56*combustion(p*1.72+.3,heat+.06,2.86);
    fire+=vec3(.27,.037,.005)*exp(-abs(base-p.y)*5.);
    c+=fire*ignite*fade*(1.-underTitle*.87)*.78;
  }
  c+=vec3(.03,.07,.135)*exp(-sq((q.x-.31)*4.)-sq((q.y-.035)*3.))*ignite;
  c*=1.-.70*smoothstep(.42,.75,length(coord-.5));
  vec3 twilight=mix(vec3(.27,.19,.14),vec3(.075,.086,.13),smoothstep(.05,.35,dusk));
  c=mix(twilight,c,smoothstep(.10,.48,dusk));
  c+=vec3(.01)*(rand(gl_FragCoord.xy)-.5);
  outColor=vec4(c*cover,cover);
}`

const anatomy =
  scene +
  `
uniform sampler2D drawing;
uniform vec4 leftEye, rightEye;
float rise(vec2 v,vec2 r) {
  vec2 p=v/r;
  return sqrt(max(0.,1.-dot(p,p)));
}
vec3 project(vec2 uv,float l,out float lens){
  vec2 p=uv-vec2(.49,.365);
  vec2 skull=p;
  skull.y-=.16*p.x;
  float dome=rise(skull+vec2(.015,.205),vec2(.265,.35));
  float face=rise(skull-vec2(.029,.025),vec2(.21,.156));
  lens=max(rise(uv-leftEye.zw,vec2(.064,.057)),rise(uv-rightEye.zw,vec2(.048,.05)));
  float tube=rise(p-vec2(.022,.344),vec2(.041,.242));
  float torso=rise(p-vec2(-.03,.483),vec2(.455,.263));
  float z=max(max(.21*dome,.157*face+.052*lens),max(.204*tube,.11*torso));
  vec3 pos=vec3(uv-.5,z+.027*l-.112);
  float k=smoothstep(.16,.93,phase);
  float yaw=.13+.092*sin(.66*time)+gaze.x*.32;
  float pitch=.017+.042*cos(.93*time)-gaze.y*.19;
  pos.xz=turn(yaw*k)*pos.xz;
  pos.yz=turn(pitch*k)*pos.yz;
  pos.xy*=1./(1.-pos.z*.62*k);
  return pos;
}

// Translate and enlarge the portrait about the pupils before changing
// the proportions of the face. The light and its pupil use the same path.
float approach(){return smoothstep(.13,.78,phase);}
vec2 registered(vec4 pairUV,vec2 relief) {
  vec4 mid=.5*(leftEye+rightEye);
  vec2 identity=(pairUV.xy-mid.xy)*vec2(.90,.90*1652./1080.)+mid.zw-.5;
  vec2 face=mix(identity,relief,smoothstep(.32,.79,phase));
  return mix(source.xy+(pairUV.xy-.5)*source.zw,center+size*face,approach());
}
`

const relief =
  anatomy +
  `
uniform sampler2D photo;
uniform float cells, baseCount, traceStart;
layout(location=0) in vec4 pairUV;
layout(location=1) in float pin;
out vec3 pigment;
out float roundness, opacity;
void main(){
  vec2 anchor=pairUV.xy, uv=pairUV.zw;
  float l=textureLod(drawing,uv,0.).r;
  vec3 human=textureLod(photo,anchor,0.).rgb;
  float collar=smoothstep(.565,.625,uv.y)*(1.-smoothstep(.065,.28,
    abs(uv.x-.517)-.88*max(0.,uv.y-.55)));
  float lock=max(smoothstep(.28,.98,pin),collar*.95*smoothstep(.17,.37,phase));
  float seed=rand(uv*1305.), dust=rand(uv.yx*515.+.2);
  float band=rand(floor(uv*vec2(24.,103.)));
  float along=(phase-.14)*1.75-uv.y*.34-uv.x*.08;
  float mixIn=mix(smoothstep(.025,.91,along+.08*(band-.5)),approach(),lock);
  float disperse=sin(mixIn*3.14159265);
  float develop=smoothstep(.385,.735,phase+.07*(.39-uv.y)+.02*(seed-.5));
  float change=mix(smoothstep(.06,.97,along-.06+seed*.11),develop,lock);
  change=mix(change,1.,collar*smoothstep(.25,.58,phase));
  // Fade the voids of the scan into the corona at the shoulders. Keep
  // the dark eye sockets opaque so the beams originate inside the face.
  float edge=smoothstep(.12,.35,abs(uv.x-.51))+.35*smoothstep(.47,.69,uv.y);
  opacity=smoothstep(.015,.16,phase)*mix(1.,smoothstep(.04,.075+.23*edge,l),change);
  if(float(gl_VertexID)>=baseCount) {
    opacity*=smoothstep(.81,.99,pin)*(1.-smoothstep(.56,.76,phase));
  }
  if(opacity<.01){
    gl_Position=vec4(3.,3.,2.,1.);gl_PointSize=1.;return;
  }
  float lens;
  vec3 pos=project(uv,l,lens);
  vec2 origin=source.xy+(anchor-.5)*source.zw;
  vec2 destination=center+size*pos.xy;
  // Keep the eyes, nose, mouth and jaw attached. Only the periphery can
  // split into shards and drift behind the moving silhouette.
  vec2 shift=turn(5.4*mixIn+TAU*seed+uv.y*6.1)*vec2(.23+.16*dust,0.);
  shift*=.035+.36*dust*dust;
  shift+=vec2((band-.5)*.19,-.053-.10*(1.-uv.y));
  shift+=turn(mixIn*1.7-.85)*(uv-.5)*.13;
  vec2 outer=mix(origin,destination,mixIn)+size*shift*disperse;
  vec2 pixel=mix(outer,registered(pairUV,pos.xy),lock);
  float shed=smoothstep(.65,.94,uv.x)*smoothstep(.69,1.,dust)*(1.-lock);
  float flight=fract(time*.148+seed);
  pixel+=size*change*shed*vec2(flight*.26,-.102*flight+.018*sin(seed*80.+time));
  gl_Position=screen(pixel,-pos.z-.42*lock*sin(approach()*3.14159265));
  float sweep=exp(-abs(along-.81)*22.)*(1.-lock);
  float line=exp(-abs(uv.y-(fract(.147*time+.12)*1.47-.18))*81.);
  float grain=size*pixelHeight/cells;
  gl_PointSize=max(1.,mix(source.w*pixelHeight/cells*1.32,
    grain*(.66+.53*sqrt(l)+.12*lens),mixIn)+disperse*mix(.87,.58,lock)+sweep*1.1);
  roundness=max(change,lock*smoothstep(.19,.42,phase));
  vec3 ivory=mix(vec3(.70,.90,1.),vec3(1.,.939,.78),smoothstep(.11,.43,uv.x));
  vec3 amber=vec3(1.,.29,.052);
  vec3 alien=mix(ivory,amber,sat(lens*.95+.72*line+.88*shed));
  alien*=min(1.48,l*1.70)*(.93+.13*seed+.7*line);
  alien+=vec3(.15,.65,1.)*.69*l*smoothstep(.64,.91,uv.x);
  alien*=1.-smoothstep(.89,1.,flight)*shed;
  alien*=smoothstep(0.,.1,uv.y+.015)*(1.-smoothstep(.92,1.,uv.y));
  float luminance=dot(human,vec3(.25,.63,.12));
  vec3 silver=mix(vec3(.48,.80,1.),vec3(1.,.91,.72),smoothstep(.25,.55,uv.x));
  vec3 etching=silver*max(0.,1.48*luminance-.27);
  human=mix(human,etching,lock*disperse*.87);
  human*=1.-.7*smoothstep(.77,.99,luminance)*smoothstep(.13,.37,phase);
  human*=1.-(1.-lock)*smoothstep(.14,.38,phase)*.81;
  pigment=mix(human,alien,change);
  pigment+=collar*disperse*vec3(.065,.16,.29)*sqrt(l);
  pigment+=amber*sweep*(.06+l)*.85;
  pigment+=disperse*(1.-lock)*(.09+.74*pow(seed,7.))*mix(amber,vec3(.3,.84,1.),step(.84,dust));
  if(float(gl_VertexID)>=traceStart){
    float crest=exp(-sq((phase-.47-1.05*(anchor.y-.42))*13.));
    gl_Position.z=-.92;
    gl_PointSize=max(1.,(.0014+.0011*seed)*pixelHeight);
    pigment=mix(vec3(.41,.79,1.),vec3(1.,.65,.32),smoothstep(.37,.58,phase));
    opacity*=smoothstep(.25,.40,phase)*(.13+.65*crest)*(.19+.81*seed);
  }
}`
const phosphor = `#version 300 es
precision highp float;
in vec3 pigment;
in float roundness, opacity;
out vec4 color;
void main(){
  float d=length(gl_PointCoord-.5);
  if(d>.5 && roundness>.38)discard;
  color=vec4(pigment*(1.-smoothstep(.32,.58,d)*roundness*.46),1.)*opacity;
}`

const lensPlane =
  anatomy +
  `
out vec2 uv;
flat out float side;
void main(){
  int i=gl_VertexID%3;
  side=step(2.5,float(gl_VertexID));
  vec4 eye=mix(leftEye,rightEye,side);
  float lens;
  vec2 p=registered(eye,project(eye.zw,textureLod(drawing,eye.zw,0.).r,lens).xy);
  vec2 corner=vec2((i<<1)&2,i&2);
  uv=(corner-.5)*vec2(1.72,.36);
  float angle=mix(.028,-.038,side)+gaze.y*.074;
  gl_Position=screen(p+turn(angle)*uv*size,0.);
}`
const prism =
  scene +
  `
in vec2 uv;
flat in float side;
out vec4 color;
void main(){
  float r=length(uv);
  float x=abs(uv.x),y=abs(uv.y);
  // Grow a warm glow first. A separate, slower envelope opens the beams.
  float k=smoothstep(.72+.02*side,1.,phase);
  float beam=exp(-y*1040.)+.27*exp(-y*172.);
  float intensity=.60+.055*sin(time*1.9+side);
  float distanceFade=exp(-x*5.8)*smoothstep(.80,1.,phase);
  vec3 c=vec3(1.,.17,.026)*beam*distanceFade;
  c+=vec3(1.,.24,.022)*(.76*exp(-r*31.)+1.6*exp(-r*116.));
  c+=vec3(1.,.72,.31)*exp(-sq(r*128.))*2.1;
  c+=vec3(.12,.43,1.)*.3*exp(-y*620.)*exp(-x*8.);
  c*=1.-smoothstep(.49,.84,x);
  color=vec4(c*k*intensity,0.);
}`
const ember =
  scene +
  `
out vec3 tint;
void main(){
  float id=float(gl_VertexID);
  float k=rand(vec2(id+.36,6.34)),scale=rand(vec2(id+.19,9.8));
  float age=fract(time*(.108+.127*scale)+k);
  float depth=rand(vec2(id+.11,2.34));
  float y=aspect<=1.?.72:1.06;
  vec2 p=vec2(rand(vec2(id+8.,12.))*aspect,y-age*(.38+.73*depth));
  p.x+=.08*sin(6.*age+id)+.035*sin(13.*age+2.*id)-age*.14;
  float a=smoothstep(.0,.18,age)*(1.-smoothstep(.43,1.,age));
  float hot=a*(.65+.35*sin(time*4.5+id));
  gl_Position=screen(p,0.);
  gl_PointSize=max(1.,pixelHeight*(.0013+.004*pow(scale,4.)));
  tint=vec3(1.5,.35+.45*k,.045+.11*k)*hot*smoothstep(.22,.75,phase);
}`
const spark = `#version 300 es
precision highp float;
in vec3 tint;
out vec4 color;
void main(){
  vec2 p=gl_PointCoord-.5;
  float a=1.-smoothstep(.08,.55,length(vec2(2.7*p.x-p.y,p.y)));
  color=vec4(a*tint,0.);
}`

// Four passes share one context. Nothing is rasterized on the resting page.
export function projection(gl, images, features) {
  function program(vertex, fragment) {
    const pipe = gl.createProgram()
    for (const [kind, src] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ]) {
      const unit = gl.createShader(kind)
      gl.shaderSource(unit, src)
      gl.compileShader(unit)
      if (!gl.getShaderParameter(unit, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(unit))
      gl.attachShader(pipe, unit)
      gl.deleteShader(unit)
    }
    gl.linkProgram(pipe)
    if (!gl.getProgramParameter(pipe, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(pipe))
    gl.useProgram(pipe)
    const active = []
    for (let i = 0; i < gl.getProgramParameter(pipe, gl.ACTIVE_UNIFORMS); i++) {
      const { name, type } = gl.getActiveUniform(pipe, i)
      const loc = gl.getUniformLocation(pipe, name)
      if (type === gl.SAMPLER_2D)
        gl.uniform1i(loc, ['photo', 'drawing', 'city', 'noiseMap'].indexOf(name))
      else active.push([name, type, loc])
    }
    return (state, primitive, n) => {
      gl.useProgram(pipe)
      for (const [key, kind, loc] of active) {
        if (kind === gl.FLOAT_VEC4) gl.uniform4fv(loc, state[key])
        else if (kind === gl.FLOAT_VEC2) gl.uniform2fv(loc, state[key])
        else gl.uniform1f(loc, state[key])
      }
      gl.drawArrays(primitive, 0, n)
    }
  }
  const gate = program(quad, landscape)
  const portrait = program(relief, phosphor)
  const lasers = program(lensPlane, prism)
  const sparks = program(ember, spark)
  let seed = 71283
  const noise = Uint8Array.from({ length: 256 * 256 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed >>> 24
  })
  for (const [i, image] of [...images, noise].entries()) {
    const tex = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0 + i)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, wrap, image === noise ? gl.REPEAT : gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    if (image === noise)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 256, 0, gl.RED, gl.UNSIGNED_BYTE, noise)
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
  }
  gl.clearColor(0, 0, 0, 0)
  const [leftEye, rightEye] = features.pupils
  const state = { leftEye, rightEye }
  const particles = gl.createVertexArray()
  const pairs = gl.createBuffer()
  let particleCount = 0
  gl.bindVertexArray(particles)
  gl.bindBuffer(gl.ARRAY_BUFFER, pairs)
  gl.enableVertexAttribArray(0)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 20, 0)
  gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 20, 16)
  gl.bindVertexArray(null)
  return {
    resize(width, height, box, budget) {
      const scale = Math.min(window.devicePixelRatio, 1.85, Math.sqrt(budget / (width * height)))
      const w = Math.round(width * scale),
        h = Math.round(height * scale)
      if (gl.canvas.width !== w || gl.canvas.height !== h) {
        gl.canvas.width = w
        gl.canvas.height = h
        gl.viewport(0, 0, w, h)
      }
      const aspect = width / height
      const tall = aspect <= 1
      const size = tall ? Math.min(aspect * 1.32, 0.722) : Math.min(0.76 * aspect, 1.085)
      const cells = Math.min(376, Math.ceil((size * Math.min(height * 1.3, h)) / 2.52))
      if (cells !== state.cells) {
        const { data, base, traceStart } = features.register(cells)
        state.baseCount = base
        state.traceStart = traceStart
        gl.bindBuffer(gl.ARRAY_BUFFER, pairs)
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
        particleCount = data.length / 5
      }
      Object.assign(state, {
        aspect,
        size,
        pixelHeight: h,
        center: tall ? [aspect * 0.5, size * 0.417 + 0.062] : [aspect * 0.719, 0.504],
        source: [
          (box.left + box.width / 2) / height,
          (box.top + box.height / 2) / height,
          box.width / height,
          box.height / height,
        ],
        cells,
      })
    },
    draw(phase, time, gaze) {
      Object.assign(state, { phase, time, gaze })
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      gate(state, gl.TRIANGLES, 3)
      gl.enable(gl.DEPTH_TEST)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.bindVertexArray(particles)
      portrait(state, gl.POINTS, phase < 0.76 ? particleCount : state.baseCount)
      gl.bindVertexArray(null)
      gl.disable(gl.DEPTH_TEST)
      if (phase > 0.2) {
        gl.blendFunc(gl.ONE, gl.ONE)
        if (phase > 0.72) lasers(state, gl.TRIANGLES, 6)
        sparks(state, gl.POINTS, state.aspect > 1 ? 835 : 355)
      }
    },
  }
}

/**
 * WebGL2 renderer behind <Starfield>. Three layers share one camera:
 *
 *   galaxy  the Milky Way's glow and dust lanes, baked once to a texture
 *   sky     the real naked-eye sky (Yale Bright Star Catalogue) plus the faint
 *           stars that make up the Milky Way; fixed in space, drifting slowly
 *   flight  nearby stars streaming past; the only layer that responds to speed
 *
 * Light is summed in linear HDR, then tone-mapped, so a bright star blooms to a
 * white core with a coloured glow instead of being drawn as a bigger dot.
 */

// ---- Look -------------------------------------------------------------------
const GALAXY_GLOW = 0.011 // diffuse Milky Way light; 0 leaves only its stars
const GALAXY_STARS = 0.6 // brightness of the faint stars along the band
const FAINT_BAND = 150000 // faint stars along the Milky Way
const FAINT_ALL = 16000 // faint stars over the whole sky
const FLIGHT = 9000
const FOCAL = 0.58 // focal length as a fraction of the longer screen edge
const MIN_FOCAL = 660 // css px; keeps phones from cramming in a desktop's worth of sky
// Where the camera starts, in galactic degrees. The bright orange core is at
// lon 0; this looks far enough along the band to keep it off-screen.
const VIEW_DESKTOP = { lon: 54, lat: 4, roll: -42 }
// On a phone the band falls to the right, brightest in the gap beside the portrait
const VIEW_PHONE = { lon: 56.5, lat: -9.5, roll: 62 }
const VIEW = Math.min(screen.width, screen.height) < 600 ? VIEW_PHONE : VIEW_DESKTOP
const DRIFT = 360 / (100 * 60e3) // degrees per ms: one lap of the galaxy in 100 min
const MAX_PIXELS = 3840 * 2160

const RAD = Math.PI / 180

// ---- Shaders ----------------------------------------------------------------

const FULLSCREEN = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`

/** Galaxy map: longitude across, latitude +-40 deg up. rgb = sqrt(light). */
const GALAXY = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 color;

float hash(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 e = vec2(0.0, 1.0);
  return mix(
    mix(mix(hash(i), hash(i + e.yxx), f.x), mix(hash(i + e.xyx), hash(i + e.yyx), f.x), f.y),
    mix(mix(hash(i + e.xxy), hash(i + e.yxy), f.x), mix(hash(i + e.xyy), hash(i + 1.0), f.x), f.y),
    f.z);
}
float fbm(vec3 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 7; i++) {
    v += a * noise(p);
    p = mat3(0.0, 0.8, 0.6, -0.8, 0.36, -0.48, -0.6, -0.48, 0.64) * p * 2.03 + 7.1;
    a *= 0.52;
  }
  return v;
}
void main() {
  float l = uv.x * 6.2831853, b = (uv.y - 0.5) * 1.3962634;
  vec3 p = vec3(cos(b) * cos(l), cos(b) * sin(l), sin(b));
  float lon = degrees(l > 3.1415927 ? l - 6.2831853 : l), lat = degrees(b);

  vec3 warp = vec3(fbm(p * 5.0), fbm(p * 5.0 + 19.0), fbm(p * 5.0 + 41.0)) - 0.5;
  float y = lat + warp.x * 5.0;
  float centre = exp(-lon * lon / 3200.0);

  // Star clouds and dust columns are both lognormal: smooth, with no plateaus
  float disc = exp(-abs(y) / mix(3.6, 6.0, centre)) * mix(0.55, 1.0, centre);
  float bulge = exp(-(lon * lon / 170.0 + y * y / 45.0));
  float clouds = exp(3.2 * (fbm(p * 11.0 + warp * 1.5) - 0.53));
  float light = (disc + bulge * 0.8) * clouds;

  // Dust hugs the plane, as filaments that split the band into the Great Rift
  float f = fbm(p * vec3(9.0, 9.0, 16.0) + warp * 2.5 + 3.0);
  float n1 = abs(2.0 * fbm(p * 16.0 + warp * 3.0 + 60.0) - 1.05);
  float fil = exp(-n1 * 9.0);
  float plane = exp(-pow((y - 0.8) / mix(3.0, 4.6, centre), 2.0));
  float dust = plane * (exp(8.0 * (f - 0.56)) + 0.9 * fil) + 0.25 * fil * exp(-abs(y) / 9.0);
  vec3 through = exp(-dust * vec3(1.25, 1.55, 1.95));

  vec3 tint = mix(vec3(0.46, 0.66, 1.0), vec3(1.0, 0.74, 0.48), clamp(centre * 0.25 + bulge * 0.95, 0.0, 1.0));
  float edge = smoothstep(40.0, 24.0, abs(lat));
  // Roll off by brightness alone, so the core keeps its colour
  color = vec4(sqrt((1.0 - exp(-light * 0.6)) * tint * through * edge), 1.0);
}`

/** Shared by both star layers. */
const STAR_COMMON = `#version 300 es
precision highp float;
uniform vec2 uHalf;   // half the canvas, px
uniform float uFocal; // px
uniform float uPx;    // device px per css px
out vec2 vPos;        // px, x along the streak from its head
flat out vec3 vLight;
flat out float vLen;
flat out float vCore;

// B-V colour index to linear rgb, brightest channel 1
vec3 starColor(float bv) {
  float t = clamp((bv + 0.3) / 2.0, 0.0, 1.0);
  vec3 c = mix(vec3(0.42, 0.62, 1.0), vec3(1.0, 0.95, 0.9), smoothstep(0.0, 0.42, t));
  return mix(c, vec3(1.0, 0.52, 0.22), smoothstep(0.38, 1.0, t));
}

// Size the quad to where the profile in STAR_FRAG fades below one grey level
void place(vec2 head, vec2 tail, float flux, vec3 tint) {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 d = tail - head;
  vLen = length(d);
  vec2 along = vLen > 0.001 ? d / vLen : vec2(1.0, 0.0);
  // Any narrower and stars shimmer as they cross pixels; any wider and a phone's
  // 3x screen draws them soft
  vCore = clamp(0.85 * uPx, 1.45, 1.7);
  flux *= pow(0.85 * uPx / vCore, 2.0); // same total light at any width
  float r = vCore * sqrt(pow(max(flux / 0.0006, 1.0), 0.42) - 1.0);
  r = max(r, vCore * 6.3 * sqrt(max(sqrt(flux * 5.0) - 1.0, 0.0))) + 1.0;
  vPos = vec2(mix(-r, vLen + r, corner.x), mix(-r, r, corner.y));
  vLight = flux * tint;
  vec2 px = head + along * vPos.x + vec2(-along.y, along.x) * vPos.y;
  gl_Position = vec4(px / uHalf, 0.0, 1.0);
}
void hide() { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }
`

const SKY_VERT = `${STAR_COMMON}
uniform mat3 uView;
uniform float uTime;
uniform sampler2D uGalaxy;
layout(location = 0) in vec3 aDir;
layout(location = 1) in vec3 aStar; // flux, B-V, share of light set by the galaxy map
void main() {
  vec3 c = aDir * uView;
  if (c.z < 0.1) { hide(); return; }
  vec2 px = c.xy / c.z * uFocal;
  if (any(greaterThan(abs(px), uHalf + 60.0 * uPx))) { hide(); return; }
  float flux = aStar.x;
  if (aStar.z > 0.0) {
    vec2 uv = vec2(atan(aDir.y, aDir.x) / 6.2831853, asin(aDir.z) / 1.3962634 + 0.5);
    vec3 g = textureLod(uGalaxy, uv, 0.0).rgb;
    flux *= mix(1.0, dot(g, g) * ${1.5 * GALAXY_STARS}, aStar.z);
  }
  if (flux < 0.0012) { hide(); return; }
  flux *= 1.0 + 0.07 * sin(uTime * (0.7 + fract(aDir.x * 91.0)) + aDir.y * 400.0);
  place(px, px, flux, starColor(aStar.y));
}`

const FLIGHT_VERT = `${STAR_COMMON}
uniform vec2 uTravel;  // whole and fractional laps of the field
uniform float uStreak; // depth covered while the shutter is open
layout(location = 0) in vec4 aSeed; // x, y, z, B-V
layout(location = 1) in float aLum;
void main() {
  float lap = aSeed.z + uTravel.y;
  float z = 1.0 - fract(lap);
  if (z < 0.012) { hide(); return; }
  // Step to a new spot each lap so the field never visibly repeats
  float n = uTravel.x + floor(lap);
  vec2 xy = fract(aSeed.xy + n * vec2(0.754877, 0.569840)) * 2.0 - 1.0;
  vec2 head = xy / z * uFocal;
  vec2 tail = xy / (z + uStreak) * uFocal;
  if (any(greaterThan(abs(head), uHalf + 200.0 * uPx)) &&
      any(greaterThan(abs(tail), uHalf + 40.0 * uPx))) { hide(); return; }
  float flux = min(aLum * 0.011 / (z * z), 14.0);
  flux *= smoothstep(1.0, 0.8, z) * smoothstep(0.012, 0.04, z);
  if (flux < 0.0012) { hide(); return; }
  // A streak spreads the same light over more pixels, softened to stay visible
  flux *= pow(1.0 + distance(head, tail) / (3.0 * uPx), -0.45);
  place(head, tail, flux, starColor(aSeed.w));
}`

const STAR_FRAG = `#version 300 es
precision highp float;
in vec2 vPos;
flat in vec3 vLight;
flat in float vLen;
flat in float vCore;
out vec4 color;
void main() {
  float t = clamp(vPos.x, 0.0, vLen);
  vec2 d = vec2(vPos.x - t, vPos.y) / vCore;
  float q = dot(d, d);
  // Moffat profile, as a telescope records a point of light, plus lens glow
  float i = pow(1.0 + q, -2.38) + 0.003 / ((1.0 + q / 40.0) * (1.0 + q / 40.0));
  float fade = 1.0 - t / max(vLen, 0.001) * smoothstep(0.0, 6.0, vLen);
  color = vec4(vLight * i * fade * fade, 1.0);
}`

const COMPOSITE = `#version 300 es
precision highp float;
uniform sampler2D uLight;
uniform sampler2D uGalaxy;
uniform mat3 uView;
uniform vec2 uHalf;
uniform float uFocal;
uniform float uGlow;
in vec2 uv;
out vec4 color;
float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
void main() {
  vec3 dir = uView * normalize(vec3((uv * 2.0 - 1.0) * uHalf / uFocal, 1.0));
  vec2 at = vec2(atan(dir.y, dir.x) / 6.2831853, asin(dir.z) / 1.3962634 + 0.5);
  vec3 g = textureLod(uGalaxy, at, 0.0).rgb;
  vec3 light = texelFetch(uLight, ivec2(gl_FragCoord.xy), 0).rgb + g * g * uGlow;
  light = 1.0 - exp(-light);
  vec3 c = mix(light * 12.92, 1.055 * pow(max(light, 1e-5), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, light));
  // --bg-void underneath; the dither hides banding in the near-black gradients
  c = vec3(4.0, 4.0, 8.0) / 255.0 + c;
  c += (hash(gl_FragCoord.xy) + hash(gl_FragCoord.yx + 57.0) - 1.0) / 255.0;
  color = vec4(c, 1.0);
}`

// ---- Renderer ---------------------------------------------------------------

/** Small seeded PRNG (mulberry32), so the sky is the same on every visit. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const direction = (lon: number, lat: number) => [
  Math.cos(lat) * Math.cos(lon),
  Math.cos(lat) * Math.sin(lon),
  Math.sin(lat),
]

const fluxOf = (mag: number) => Math.pow(10, -0.38 * (mag - 3.5))

/** Decode bright-stars.bin (see build_star_catalog.py). */
function decodeCatalog(buf: ArrayBuffer) {
  const view = new DataView(buf)
  const out = new Float32Array(buf.byteLength)
  for (let i = 0; i < buf.byteLength / 6; i++) {
    const at = i * 6
    const lon = (view.getUint16(at, true) / 65535) * 2 * Math.PI
    const lat = (view.getInt16(at + 2, true) / 32767) * (Math.PI / 2)
    const mag = view.getUint8(at + 4) / 25 - 2
    out.set([...direction(lon, lat), fluxOf(mag), view.getInt8(at + 5) / 50, 0], at)
  }
  return out
}

function faintStars() {
  const rnd = random(7)
  const out = new Float32Array((FAINT_BAND + FAINT_ALL) * 6)
  for (let i = 0; i < FAINT_BAND + FAINT_ALL; i++) {
    const band = i < FAINT_BAND
    // Half the band crowds toward the galactic centre
    const lon = band && rnd() < 0.5 ? (rnd() + rnd() + rnd() - 1.5) * 1.5 : rnd() * 2 * Math.PI
    const lat = band
      ? Math.max(-0.6, Math.min(0.6, -Math.log(1 - rnd()) * 0.13 * (rnd() < 0.5 ? -1 : 1)))
      : Math.asin(rnd() * 2 - 1)
    const mag = 10 + Math.log10(rnd() + 1e-4) / 0.45 // fainter stars are more common
    const bv = 0.1 + (rnd() + rnd()) * 0.65
    out.set([...direction(lon, lat), fluxOf(Math.max(mag, 6)), bv, band ? 1 : 0], i * 6)
  }
  return out
}

function flightStars() {
  const rnd = random(11)
  const out = new Float32Array(FLIGHT * 5)
  for (let i = 0; i < FLIGHT; i++) {
    const lum = Math.min(Math.pow(rnd() + 1e-3, -0.75) * 0.5, 22)
    out.set([rnd(), rnd(), rnd(), -0.2 + Math.pow(rnd(), 1.4) * 1.7, lum], i * 5)
  }
  return out
}

export interface Sky {
  /** False if the size hasn't changed, so the canvas still holds its picture */
  resize(): boolean
  /** @param travel laps flown  @param speed laps per ms  @param warp 0 cruise .. 1 full throttle */
  render(time: number, travel: number, speed: number, warp: number): void
  addCatalog(data: ArrayBuffer): void
}

export async function createSky(canvas: HTMLCanvasElement): Promise<Sky | null> {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false })
  if (!gl) return null
  const hdr = !!gl.getExtension('EXT_color_buffer_float') || !!gl.getExtension('EXT_color_buffer_half_float')

  const compile = (vert: string, frag: string) => {
    const p = gl.createProgram()!
    for (const [type, src] of [[gl.VERTEX_SHADER, vert], [gl.FRAGMENT_SHADER, frag]] as const) {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      gl.attachShader(p, s)
    }
    gl.linkProgram(p)
    return p
  }

  const program = (p: WebGLProgram) => {
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
      const logs = gl.getAttachedShaders(p)!.map((s) => gl.getShaderInfoLog(s))
      throw new Error(`Starfield shader: ${gl.getProgramInfoLog(p)} ${logs.join(' ')}`)
    }
    const at: Record<string, WebGLUniformLocation | null> = {}
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) ?? 0
    for (let i = 0; i < n; i++) {
      const { name } = gl.getActiveUniform(p, i)!
      at[name] = gl.getUniformLocation(p, name)
    }
    return { p, at }
  }

  /** One instance per star; the quad's corners come from gl_VertexID. */
  const layer = (data: Float32Array, sizes: number[]) => {
    const vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    const stride = sizes.reduce((a, b) => a + b)
    let offset = 0
    sizes.forEach((size, i) => {
      gl.enableVertexAttribArray(i)
      gl.vertexAttribPointer(i, size, gl.FLOAT, false, stride * 4, offset * 4)
      gl.vertexAttribDivisor(i, 1)
      offset += size
    })
    return { vao, buffer, count: data.length / stride }
  }

  const texture = (filter: number, wrap: number) => {
    const t = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }

  // Asking about a program blocks the page until it has compiled, so let the
  // browser finish them in the background first. Nothing else here may await:
  // the rest relies on GL bindings staying put.
  const programs = [
    compile(SKY_VERT, STAR_FRAG),
    compile(FLIGHT_VERT, STAR_FRAG),
    compile(FULLSCREEN, COMPOSITE),
    compile(FULLSCREEN, GALAXY),
  ]
  const parallel = gl.getExtension('KHR_parallel_shader_compile')
  while (parallel && programs.some((p) => gl.getProgramParameter(p, parallel.COMPLETION_STATUS_KHR) === false)) {
    await new Promise((r) => setTimeout(r, 16))
  }
  const [skyProg, flightProg, compositeProg, galaxyProg] = programs.map(program)
  const faint = faintStars()
  const faintLayer = layer(faint, [3, 3])
  const skyLayers = [faintLayer]
  const flightLayer = layer(flightStars(), [4, 1])
  const empty = gl.createVertexArray()
  const fbo = gl.createFramebuffer()
  gl.blendFunc(gl.ONE, gl.ONE)

  // Bake the galaxy once
  const galaxy = texture(gl.LINEAR, gl.REPEAT)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 3072, 684, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, galaxy, 0)
  gl.viewport(0, 0, 3072, 684)
  gl.useProgram(galaxyProg.p)
  gl.bindVertexArray(empty)
  gl.drawArrays(gl.TRIANGLES, 0, 3)

  const light = texture(gl.NEAREST, gl.CLAMP_TO_EDGE)
  let px = 1
  let sized = false
  let culledAt = NaN // camera longitude the faint stars were last picked for

  const resize = () => {
    // The canvas's own size, which holds still while a phone's address bar slides
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    px = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(MAX_PIXELS / (w * h)))
    const [cw, ch] = [Math.round(w * px), Math.round(h * px)]
    if (sized && cw === canvas.width && ch === canvas.height) return false
    canvas.width = cw
    canvas.height = ch
    sized = true
    culledAt = NaN
    gl.bindTexture(gl.TEXTURE_2D, light)
    gl.texImage2D(
      gl.TEXTURE_2D, 0, hdr ? gl.RGBA16F : gl.RGBA8, canvas.width, canvas.height, 0,
      gl.RGBA, hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null,
    )
    return true
  }

  /** Keep only the faint stars near the view; most of the sky is off-screen. */
  const cull = ([x, y, z]: number[], focal: number) => {
    const reach = Math.atan(Math.hypot(canvas.width, canvas.height) / 2 / focal) + 4 * RAD
    const min = Math.cos(reach)
    const near = new Float32Array(faint.length)
    let n = 0
    for (let i = 0; i < faint.length; i += 6) {
      if (faint[i] * x + faint[i + 1] * y + faint[i + 2] * z < min) continue
      for (let k = 0; k < 6; k++) near[n++] = faint[i + k]
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, faintLayer.buffer)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, near, 0, n)
    faintLayer.count = n / 6
  }

  /** Columns: the camera's right, up and forward axes in galactic space. */
  const viewMatrix = (time: number) => {
    const lon = (VIEW.lon + time * DRIFT) * RAD
    const [fx, fy, fz] = direction(lon, VIEW.lat * RAD)
    const [rx, ry] = [Math.sin(lon), -Math.cos(lon)] // longitude grows to the left
    const [ux, uy, uz] = [ry * fz, -rx * fz, rx * fy - ry * fx]
    const c = Math.cos(VIEW.roll * RAD)
    const s = Math.sin(VIEW.roll * RAD)
    return [
      c * rx + s * ux, c * ry + s * uy, s * uz,
      c * ux - s * rx, c * uy - s * ry, c * uz,
      fx, fy, fz,
    ]
  }

  const render: Sky['render'] = (time, travel, speed, warp) => {
    const view = viewMatrix(time)
    // Sized to the screen, not the window: resizing crops the sky, never zooms it
    const focal = Math.max(screen.width * FOCAL, screen.height * FOCAL, MIN_FOCAL) * px
    const lon = time * DRIFT
    if (!(Math.abs(lon - culledAt) < 2)) {
      cull(view.slice(6), focal)
      culledAt = lon
    }
    const use = ({ p, at }: ReturnType<typeof program>) => {
      gl.useProgram(p)
      gl.uniform2f(at.uHalf, canvas.width / 2, canvas.height / 2)
      gl.uniform1f(at.uFocal, focal)
      gl.uniform1i(at.uGalaxy, 0)
      return at
    }

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, galaxy)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, light, 0)
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)

    let at = use(skyProg)
    gl.uniform1f(at.uPx, px)
    gl.uniform1f(at.uTime, (time / 1000) % 3600)
    gl.uniformMatrix3fv(at.uView, false, view)
    for (const { vao, count } of skyLayers) {
      gl.bindVertexArray(vao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
    }

    at = use(flightProg)
    gl.uniform1f(at.uPx, px)
    gl.uniform2f(at.uTravel, Math.floor(travel) % 4096, travel % 1)
    gl.uniform1f(at.uStreak, speed * (16 + 50 * warp))
    gl.bindVertexArray(flightLayer.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, flightLayer.count)

    gl.disable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    at = use(compositeProg)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, light)
    gl.uniform1i(at.uLight, 1)
    gl.uniform1f(at.uGlow, GALAXY_GLOW)
    gl.uniformMatrix3fv(at.uView, false, view)
    gl.bindVertexArray(empty)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  const addCatalog = (data: ArrayBuffer) => {
    skyLayers.push(layer(decodeCatalog(data), [3, 3]))
  }

  resize()
  return { resize, render, addCatalog }
}

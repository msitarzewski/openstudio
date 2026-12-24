/**
 * table-scene.js
 * The room, lit by the people in it.
 *
 * The set was rendered once for every lamp (tools/table/set.py). Light adds up, so
 * this adds the pictures together and turns each lamp up and down with the voice
 * of the person under it. People are drawn as figures in their chairs. An AI voice
 * is never drawn as a person: it is a ring of light.
 *
 * Decoration only: everything it shows is also in the page as text.
 */

import { SEATS } from '../seating.js';

const FOLDER = new URL('../../img/table/', import.meta.url).href;
const LAYERS = ['room', 'air', 'me', ...SEATS.map((_, i) => `seat${i}`)];
const COUNT = SEATS.length;
const LENS = { wide: 24 / 36, tall: 29 / 36 };       // picture widths per metre, at one metre
const RATIO = { wide: 16 / 9, tall: 3 / 4 };
const EMPTY = 0.035;    // lamp over an empty chair
const SEATED = 0.2;     // someone sits there, quietly
const MUTED = 0.09;
const SPEAKING = 1.3;  // added by a full voice
const MAX_PIXELS = 2560 * 1440;
const TINTS = [[1, 0.72, 0.5], [0.95, 0.6, 0.55], [0.8, 0.78, 0.62], [0.72, 0.74, 0.95], [0.95, 0.68, 0.8], [0.65, 0.85, 0.8]];

const VERTEX = `#version 300 es
in vec2 corner; out vec2 at;
uniform vec4 crop;
void main() { at = crop.xy + (corner * 0.5 + 0.5) * crop.zw; gl_Position = vec4(corner, 0.0, 1.0); }`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 at; out vec4 color;
uniform sampler2D ${LAYERS.join(', ')}, front;
uniform float lamp[${COUNT}], voice[${COUNT}], kind[${COUNT}];   // kind: 0 nobody, 1 person, 2 AI; in between while they arrive
uniform vec3 place[${COUNT}], tint[${COUNT}];                    // place: x, y, picture widths per metre there
uniform float roomLight, airLight, meLight, ratio, time;

vec3 light(sampler2D layer) { vec3 c = texture(layer, at).rgb; return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

float blend(float a, float b, float k) { float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0); return mix(b, a, h) - k * h * (1.0 - h); }

// p in metres from the middle of the head, y down. A figure in the dark: the lamp
// above only catches the hair and the shoulders.
void person(inout vec3 c, vec2 p, float lit, float loud, vec3 hue, float here, float hidden) {
  float x = abs(p.x);
  float narrow = 0.078 + 0.018 * smoothstep(0.08, -0.06, p.y);              // jaw to crown
  float head = (length(vec2(p.x / narrow, p.y / 0.122)) - 1.0) * 0.085;
  float neck = max(x - 0.052 - 0.10 * smoothstep(0.12, 0.23, p.y), abs(p.y - 0.16) - 0.09);
  float slope = 0.205 + 0.055 * smoothstep(0.05, 0.22, x) + 0.9 * max(0.0, x - 0.17) * max(0.0, x - 0.17) * 12.0;
  float body = max(slope - p.y, x - 0.232 - 0.03 * smoothstep(0.25, 0.6, p.y)) * 0.8;
  float shape = blend(blend(head, neck, 0.035), body, 0.05);
  float cover = smoothstep(0.005, -0.005, shape) * smoothstep(0.95, 0.75, p.y) * here * (1.0 - hidden);
  if (cover <= 0.0) return;
  float depth = -shape;
  float crown = smoothstep(0.02, -0.11, p.y);
  float shoulder = smoothstep(0.16, 0.21, p.y) * smoothstep(0.40, 0.20, p.y);
  float rim = exp(-depth / 0.011) * (crown + shoulder) + 0.30 * exp(-depth / 0.035) * (crown + 0.8 * shoulder);
  rim += 0.05 * exp(-depth / 0.010);                                          // the wall behind
  vec3 skin = vec3(0.0035, 0.0025, 0.0028) + mix(vec3(1.0, 0.74, 0.48), hue, 0.35) * rim * lit * 0.62;
  // Their voice glows where a voice is.
  vec2 throat = p - vec2(0.0, 0.13);
  skin += vec3(1.0, 0.50, 0.20) * exp(-dot(throat, throat) / (0.003 + 0.014 * loud)) * loud * 0.55;
  c = mix(c, skin, cover);
}

void ring(inout vec3 c, vec2 p, float loud, float here, float hidden) {
  p.y -= 0.05;
  float far = length(p);
  float fade = smoothstep(0.75, 0.1, far);                        // gone before the edge of what we draw
  vec2 to = p / max(far, 0.001);
  // Three slow waves around the circle; built from x and y, so there is no seam
  float two = to.x * to.x - to.y * to.y, two_ = 2.0 * to.x * to.y;
  float three = to.x * (4.0 * to.x * to.x - 3.0), three_ = to.y * (3.0 - 4.0 * to.y * to.y);
  float wave = two * cos(time * 1.3) + two_ * sin(time * 1.3) + three * cos(time * 2.1) - three_ * sin(time * 2.1);
  float light = 0.0;
  for (int i = 0; i < 3; i++) {
    float turn = float(i) - 1.0;
    float radius = 0.135 + 0.012 * loud + wave * (0.002 + 0.011 * loud) * (1.0 + turn * 0.9) + turn * 0.010 * loud;
    float away = abs(far - radius);
    light += 0.00022 / (away * away + 0.00007) * (0.16 + 0.34 * loud);
  }
  light += 0.0035 / (far * far + 0.02) * (0.25 + loud);
  c += vec3(0.38, 0.74, 1.0) * light * fade * here * (1.0 - hidden);
}

void main() {
  vec3 c = light(room) * roomLight + light(air) * airLight + light(me) * meLight;
  ${SEATS.map((_, i) => `c += light(seat${i}) * lamp[${i}];`).join('\n  ')}
  float hidden = texture(front, at).r;
  for (int i = 0; i < ${COUNT}; i++) {
    if (kind[i] <= 0.0) continue;
    vec2 p = (at - place[i].xy) * vec2(1.0, 1.0 / ratio) / place[i].z;
    if (abs(p.x) > 0.8 || p.y < -0.8 || p.y > 1.0) continue;
    if (kind[i] > 1.0) ring(c, p, voice[i], kind[i] - 1.0, hidden);
    else person(c, p, lamp[i], voice[i], tint[i], kind[i], hidden);
  }
  c = clamp(c * (2.51 * c + 0.03) / (c * (2.43 * c + 0.59) + 0.14), 0.0, 1.0);
  c = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  color = vec4(c + (hash(gl_FragCoord.xy + time) - 0.5) / 160.0, 1.0);   // the noise hides steps in the dark
}`;

/**
 * @param {object} [options]
 * @param {() => void} [options.onLayout] - the seats have moved, see placeOf()
 * @param {[number, number]} [options.size] - for a film: this many pixels, and only step() draws
 * @param {number} [options.closer] - for a film: the part of the picture's width to show
 */
export function createTableScene({ onLayout = () => {}, size = null, closer = 1 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'table-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  const seats = SEATS.map(() => ({ kind: 0, target: 0, muted: false, level: 0, voice: 0, lamp: EMPTY, tint: TINTS[0] }));
  const own = { muted: false, level: 0, voice: 0, lamp: SEATED };
  let live = 0;
  let air = 0;
  let shape = null;       // 'wide' | 'tall'
  let crowded = false;     // the outermost chairs are taken, so step back
  let crop = [0, 0, 1, 1];
  let gl = null;
  let program = null;
  let uniforms = {};
  let textures = null;
  let loading = 0;
  let loaded = Promise.resolve();
  let frame = 0;
  let last = 0;
  let stopped = false;

  function start() {
    gl = canvas.getContext('webgl2', { alpha: false, antialias: false, powerPreference: 'low-power' });
    if (!gl) return;
    program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, 'corner');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) {
        console.error('[Table] The light could not be set up:', gl.getProgramInfoLog(program),
          ...gl.getAttachedShaders(program).map((shader) => gl.getShaderInfoLog(shader)));
      }
      gl = null; // the still picture behind the canvas stays
      return;
    }
    gl.useProgram(program);
    uniforms = new Proxy({}, { get: (known, name) => (known[name] ??= gl.getUniformLocation(program, name)) });
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    [...LAYERS, 'front'].forEach((name, unit) => gl.uniform1i(uniforms[name], unit));
  }

  /** All or nothing: a room with half of its lamps looks broken. */
  async function load(name) {
    const turn = ++loading;
    try {
      const pictures = await Promise.all([...LAYERS, 'front'].map(async (layer) => {
        const picture = new Image();
        picture.src = `${FOLDER}${name}/${layer}.webp`;
        await picture.decode();
        return picture;
      }));
      if (turn !== loading || !gl || stopped) return;
      textures?.forEach((texture) => gl.deleteTexture(texture));
      textures = pictures.map((picture, unit) => {
        const texture = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, picture);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return texture;
      });
      gl.uniform1f(uniforms.ratio, RATIO[name]);
      SEATS.forEach((seat, i) => {
        const { x, y, distance } = seat[name];
        gl.uniform3f(uniforms[`place[${i}]`], x, y, LENS[name] / distance);
      });
      canvas.classList.add('is-lit');
      wake();
    } catch (error) {
      if (turn === loading) console.error('[Table] The room could not be loaded:', error);
    }
  }

  /** Fill the space like `object-fit: cover`, keeping the people in view. */
  function layout() {
    const [width, height] = size || [canvas.clientWidth, canvas.clientHeight];
    if (!width || !height) return;
    const next = width / height > (crowded ? 1.7 : 1.05) ? 'wide' : 'tall';
    const scale = size ? 1 : Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (width * height)));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const part = (width / height) / RATIO[next];
    // Stepping back shows more than was rendered. The wall and the floor go on in straight lines.
    const [w, h] = part > 1 || crowded ? [1, 1 / part] : [part, 1];
    crop = [(1 - w) / 2, (1 - h) * (next === 'wide' ? 0.35 : h > 1 ? 0 : 0.2), w, h];
    if (closer < 1) crop = [(1 - w * closer) / 2, 0.1 * (1 - closer) / 0.4, w * closer, h * closer];
    if (next !== shape) {
      shape = next;
      canvas.parentElement?.style.setProperty('--table-still', `url("${FOLDER}${shape}/still.webp")`);
      if (gl) loaded = load(shape);
    }
    if (gl) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform4f(uniforms.crop, crop[0], crop[1] + crop[3], crop[2], -crop[3]); // pictures start at the top
    }
    onLayout();
    wake();
  }

  /** Quick to light up, slow to fade, like a filament. */
  const follow = (value, target, seconds, rise, fall) => value + (target - value) * (1 - Math.exp(-seconds / (target > value ? rise : fall)));

  function draw(now) {
    frame = 0;
    if (stopped || !gl || !textures) return;
    const seconds = Math.max(0, Math.min(0.1, (now - last) / 1000 || 0.016));
    last = now;
    const [rise, fall] = calm.matches ? [1.5, 1.5] : [0.05, 0.38];
    let moving = false;
    const lampFor = (person, seated) => (!seated ? EMPTY : person.muted ? MUTED : SEATED + SPEAKING * person.voice);
    for (const [i, seat] of seats.entries()) {
      seat.voice = follow(seat.voice, seat.muted ? 0 : seat.level, seconds, rise, fall);
      // Someone else takes this chair: the one before them fades out first.
      const same = !seat.kind || !seat.target || (seat.kind > 1) === (seat.target > 1);
      const base = (same ? seat.target : seat.kind) > 1 ? 1 : 0;
      const goal = same && seat.target ? 1 : 0;
      const shown = follow(seat.kind ? Math.max(0, seat.kind - base) : 0, goal, seconds, 0.35, 0.25);
      seat.kind = goal || shown > 0.01 ? base + Math.max(0.0001, shown) : 0;
      seat.lamp = follow(seat.lamp, lampFor(seat, seat.target), seconds, rise, fall);
      gl.uniform1f(uniforms[`lamp[${i}]`], seat.lamp);
      gl.uniform1f(uniforms[`voice[${i}]`], seat.voice);
      gl.uniform1f(uniforms[`kind[${i}]`], seat.kind);
      gl.uniform3fv(uniforms[`tint[${i}]`], seat.tint);
      if (seat.target > 1 || seat.voice > 0.004 || Math.abs(seat.lamp - lampFor(seat, seat.target)) > 0.002 || Math.abs(shown - goal) > 0.01 || !same) moving = true;
    }
    own.voice = follow(own.voice, own.muted ? 0 : own.level, seconds, rise, fall);
    own.lamp = follow(own.lamp, lampFor(own, true), seconds, rise, fall);
    air = follow(air, live, seconds, 0.5, 0.8);
    if (own.voice > 0.004 || Math.abs(air - live) > 0.004) moving = true;
    gl.uniform1f(uniforms.meLight, own.lamp);
    gl.uniform1f(uniforms.airLight, air);
    gl.uniform1f(uniforms.roomLight, 1);
    gl.uniform1f(uniforms.time, calm.matches ? 0 : (now / 1000) % 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (moving) wake(); // a silent room costs nothing
  }

  function wake() {
    // Not while it is off the page: coming back is a new size, which wakes it
    if (!size && !frame && !stopped && gl && textures && canvas.isConnected) frame = requestAnimationFrame(draw);
  }

  const watcher = new ResizeObserver(layout);
  if (!size) watcher.observe(canvas);
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    textures = null;
    canvas.classList.remove('is-lit'); // shows the still picture behind it
  });
  canvas.addEventListener('webglcontextrestored', () => { start(); shape = null; layout(); });
  start();
  if (size) layout();

  return {
    element: canvas,

    /** Resolves when the room can be drawn. False: this browser cannot. */
    ready: () => loaded.then(() => Boolean(gl && textures)),

    /** Draw one frame now. Copy it in the same breath: the browser clears it afterwards. */
    step: draw,

    /** Where the head of whoever sits there is, in CSS pixels, and the pixels per metre there. */
    placeOf(index) {
      if (!shape) return null;
      const { x, y, distance } = SEATS[index][shape];
      const [width, height] = size || [canvas.clientWidth, canvas.clientHeight];
      return {
        x: ((x - crop[0]) / crop[2]) * width,
        y: ((y - crop[1]) / crop[3]) * height,
        metre: ((LENS[shape] / distance) / crop[2]) * width
      };
    },

    /**
     * @param {{ live: boolean, me: { muted: boolean }, people: Array<{ seat: number, ai: boolean, muted: boolean, name: string }> }} view
     */
    update({ live: isLive, me, people }) {
      live = isLive ? 1 : 0;
      own.muted = me.muted;
      const taken = new Map(people.map((person) => [person.seat, person]));
      const full = people.some(({ seat }) => seat >= 5);
      if (full !== crowded) {
        crowded = full;
        layout();
      }
      seats.forEach((seat, i) => {
        const person = taken.get(i);
        seat.target = person ? (person.ai ? 2 : 1) : 0;
        seat.muted = Boolean(person?.muted);
        if (!person) seat.level = 0;
        else seat.tint = TINTS[[...person.name].reduce((sum, letter) => sum + letter.codePointAt(0), 0) % TINTS.length];
      });
      wake();
    },

    /** @param {(seat: number|'me') => number} levelOf - 0 to 1 */
    levels(levelOf) {
      const heard = (level) => Math.min(1, Math.max(0, (level - 0.08) / 0.34)); // a normal voice lights the lamp fully
      seats.forEach((seat, i) => { if (seat.target) seat.level = heard(levelOf(i)); });
      own.level = heard(levelOf('me'));
      wake();
    },

    destroy() {
      stopped = true;
      cancelAnimationFrame(frame);
      watcher.disconnect();
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
  };
}

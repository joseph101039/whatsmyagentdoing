// Dumps the 14 built-in rooms (2-8 desk pods, light and dark) and the 12
// characters in a plain form that agentdeck/tools/office-baker turns into
// SceneKit files. Usage: node scripts/export-rooms.cjs <new dir>
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PODS = [2, 3, 4, 5, 6, 7, 8];
// Clips the office asks for; the models carry 32.
const CLIPS = ['idle', 'walk', 'sit', 'emote-yes', 'holding-right', 'holding-both', 'interact-right', 'interact-left'];
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

// Everything a baked file depends on. The app checks the two files it loads
// itself; packaging checks them all.
function sources() {
  const out = {};
  for (const f of ['public/office.js', 'public/office-native-sim.js', 'web/office3d.js', 'public/office3d.js', 'scripts/export-rooms.cjs']) out[f] = sha(fs.readFileSync(path.join(ROOT, f)));
  out.three = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/three/package.json'))).version;
  const models = crypto.createHash('sha256');
  for (const dir of ['characters', 'furniture']) {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).forEach((e) => {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else models.update(path.relative(ROOT, f)).update(fs.readFileSync(f));
    });
    walk(path.join(ROOT, 'assets/kenney', dir));
  }
  out['assets/kenney'] = models.digest('hex');
  return out;
}

// ---- in the page: build one room and describe it

async function dumpRoom({ pods }) {
  const o = window.__office;
  o.plan = o.buildPlan(pods * 4 - 2);
  if (o.plan.desks.length !== pods * 4) throw new Error(`${pods} pods gave ${o.plan.desks.length} desks`);
  o.frame(performance.now());
  if (o.loadError) throw new Error(o.loadError);
  const { plan, room } = o;
  room.updateMatrixWorld(true);

  // Parts that move or change stay separate nodes with a name.
  const names = new Map(), groups = new Map();
  plan.desks.forEach((d, i) => { const m = o.screens.get(d); if (!m) throw new Error(`desk ${i} has no screen`); names.set(m, `screen-${i}`); });
  // Fully lit: the frame above may have caught a light in its dark blink.
  o.blinkers.forEach((b) => { names.set(b.m, `led-${b.r * 4 + b.k}`); b.m.material.emissiveIntensity = 1; });
  if (o.arcadeScreen) names.set(o.arcadeScreen, 'arcade');
  if (o.ball) names.set(o.ball, 'ball');
  if (o.bedCover) names.set(o.bedCover, 'cover');
  (o.rods || []).forEach((r, i) => groups.set(r, `rod-${i}`));

  const b64 = (a) => { const u = new Uint8Array(a.buffer); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s); };
  const textures = [], known = new Map();
  const texture = (t) => {
    if (!t || !t.image) return -1;
    if (!known.has(t.image)) {
      const c = document.createElement('canvas'); c.width = t.image.width; c.height = t.image.height;
      c.getContext('2d').drawImage(t.image, 0, 0);
      known.set(t.image, textures.length); textures.push(c.toDataURL('image/png').split(',')[1]);
    }
    return known.get(t.image);
  };
  const rgb = (c) => (c ? [c.r, c.g, c.b] : [0, 0, 0]); // linear
  const meshes = [], lights = [], left = [];
  const add = (geometry, matrix, k, extra) => {
    const P = geometry.attributes.position, N = geometry.attributes.normal, T = geometry.attributes.uv, count = P.count;
    const pos = new Float32Array(count * 3), nor = new Float32Array(count * 3), uv = new Float32Array(count * 2);
    const v = room.position.clone(), nm = room.normalMatrix.clone().getNormalMatrix(matrix);
    if (k.map) k.map.updateMatrix();
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(matrix).toArray(pos, i * 3);
      v.fromBufferAttribute(N, i).applyMatrix3(nm).normalize().toArray(nor, i * 3);
      let x = T ? T.getX(i) : 0, y = T ? T.getY(i) : 0;
      if (k.map) { const e = k.map.matrix.elements, X = e[0] * x + e[3] * y + e[6]; y = e[1] * x + e[4] * y + e[7]; x = X; if (k.map.flipY) y = 1 - y; }
      uv[i * 2] = x; uv[i * 2 + 1] = y;
    }
    const idx = geometry.index ? Uint32Array.from(geometry.index.array) : Uint32Array.from({ length: count }, (_, i) => i);
    if (matrix.determinant() < 0) for (let i = 0; i < idx.length; i += 3) [idx[i], idx[i + 1]] = [idx[i + 1], idx[i]];
    meshes.push({ name: '', group: '', pos: b64(pos), nor: b64(nor), uv: b64(uv), idx: b64(idx), color: rgb(k.color), emissive: rgb(k.emissive), glow: k.emissiveIntensity ?? 0,
      rough: k.roughness ?? 1, metal: k.metalness ?? 0, opacity: k.transparent ? k.opacity : 1, map: texture(k.map), doubleSided: k.side === 2, ...extra });
  };
  let windows = 0;
  const visit = (m, group, base) => {
    if (m.isPointLight) {
      const p = m.getWorldPosition(m.position.clone());
      lights.push({ name: m === o.lampLight ? 'lamp' : 'booth', at: p.toArray(), color: rgb(m.color), intensity: m === o.lampLight ? 2.2 : m.intensity, distance: m.distance });
    } else if (m.isLine) {
      // WebGL draws these one pixel wide; SceneKit needs a surface, here about
      // a pixel on a Retina screen. They
      // hang flat on the back wall, so a thin strip facing +z does.
      const P = m.geometry.attributes.position, half = 0.007, pos = [], nor = [], idx = [], v = m.position.clone();
      for (let i = 0; i + 1 < P.count; i++) {
        const a = v.fromBufferAttribute(P, i).applyMatrix4(m.matrixWorld).toArray(), b = v.fromBufferAttribute(P, i + 1).applyMatrix4(m.matrixWorld).toArray();
        const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, ex = dx / l * half, ey = dy / l * half, n = pos.length / 3;
        pos.push(a[0] - ex + ey, a[1] - ey - ex, a[2], b[0] + ex + ey, b[1] + ey - ex, b[2], b[0] + ex - ey, b[1] + ey + ex, b[2], a[0] - ex - ey, a[1] - ey + ex, a[2]);
        for (let q = 0; q < 4; q++) nor.push(0, 0, 1);
        idx.push(n, n + 1, n + 2, n, n + 2, n + 3);
      }
      meshes.push({ name: '', group: '', pos: b64(Float32Array.from(pos)), nor: b64(Float32Array.from(nor)), uv: b64(new Float32Array(pos.length / 3 * 2)), idx: b64(Uint32Array.from(idx)),
        color: rgb(m.material.color), emissive: [0, 0, 0], glow: 0, rough: 1, metal: 0, opacity: 1, map: -1, doubleSided: true, unlit: true, cast: false, hidden: false, origin: [0, 0, 0] });
    } else if (m.isMesh) {
      if (Array.isArray(m.material)) throw new Error('a mesh with several materials is not supported');
      let name = names.get(m) || '';
      if (m.material === o.windowMat) name = `window-${windows++}`;
      // Movers keep their own origin, so the app only has to set a position.
      const origin = group ? base.elements.slice(12, 15) : name === 'ball' ? [0, 0, 0] : null;
      let matrix = m.matrixWorld;
      if (group) matrix = base.clone().invert().multiply(m.matrixWorld);
      else if (name === 'ball') matrix = m.matrixWorld.clone().setPosition(0, 0, 0);
      add(m.geometry, matrix, m.material, { name, group, cast: m.castShadow, hidden: !m.visible, origin: origin || [0, 0, 0] });
    } else if (!m.isGroup && m.type !== 'Object3D') left.push(m.type);
    const g = groups.get(m);
    for (const c of m.children) visit(c, g || group, g ? m.matrixWorld : base);
  };
  visit(room, '', null);
  if (left.length) throw new Error(`not exported: ${left}`);

  // Same measurement the browser makes when someone sits down.
  o.ball && (o.ball.visible = false);
  const seat = (q, fallback) => o.seatHeight(q.x, q.y, fallback);
  const manifest = {
    code: window.NativeSim.planCode(plan, o.pal.dark), dark: !!o.pal.dark, pods, W: plan.W, D: plan.D, desks: plan.desks.map((d) => seat(d.seat, 0.34)), pois: plan.pois.map((q) => (q.sit && !q.bed ? seat(q, q.sit) : 0)),
    parts: { screens: plan.desks.length, leds: o.blinkers.length, rods: (o.rods || []).length, windows, arcade: !!o.arcadeScreen, ball: !!o.ball, cover: !!o.bedCover, lamp: !!o.lampLight },
  };
  o.camera.updateMatrixWorld();
  const c = o.camera;
  // Where people sit, for measuring the baked room again.
  const spot = (q) => [q.x, q.y], seats = { desks: plan.desks.map((d) => spot(d.seat)), pois: plan.pois.map(spot) };
  return { manifest, meshes, textures, lights, seats, camera: { m: c.matrixWorld.elements.slice(), left: c.left, right: c.right, top: c.top, bottom: c.bottom, zoom: c.zoom },
    sun: { at: o.sun.position.toArray(), to: o.sun.target.position.toArray(), color: rgb(o.sun.color), radius: o.sun.shadow.camera.right }, hemi: { sky: rgb(o.hemi.color), ground: rgb(o.hemi.groundColor) } };
}

// How the browser plays each character: its size, the clips as three.js
// loaded them, and a run through every change from one clip to another with
// where a point fixed to each bone is on the way. The point is off the bone's
// origin, so a wrong turn shows as well as a wrong place.
// The baked characters are checked against that run.
function dumpPeople({ clips }) {
  const o = window.__office, r = (v) => [v.x, v.y, v.z].map((n) => +n.toFixed(5));
  return o.chars.map((gltf, i) => {
    const a = o.actorFor({ key: `pose-${i}`, h: i, x: 0, y: 0, s: {} }), bones = [], run = [];
    let file = '';
    // three.js numbers repeated node names
    a.obj.traverse((n) => { if (n.isBone) bones.push(n); if (/^character-/.test(n.name)) file = n.name.replace(/_\d+$/, ''); });
    const step = (clip, dt) => {
      o.play(a, clip);
      a.mixer.update(dt);
      a.obj.updateMatrixWorld(true);
      run.push({ clip, dt, bones: Object.fromEntries(bones.map((n) => [n.name, r(n.localToWorld(n.position.clone().set(0.3, -0.4, 0.15)))])) });
    };
    for (const from of clips) for (const to of clips) if (from !== to) { step(from, 0.05); step(from, 0.4); step(to, 0.1); step(to, 0.3); }
    // Changes that come before the last one is over, there and back.
    for (let k = 0; k < 60; k++) step(clips[(k * 7 + (k % 3) * 2) % clips.length], 0.04 + (k % 4) * 0.03);
    const tracks = Object.fromEntries(clips.map((name) => {
      const clip = gltf.animations.find((c) => c.name === name);
      if (!clip) throw new Error(`${file} has no clip ${name}`);
      return [name, { duration: clip.duration, tracks: clip.tracks.map((t) => {
        const [, bone, kind] = /^(.+)\.(quaternion|position)$/.exec(t.name) || [];
        if (!bone) throw new Error(`${file} ${name} animates ${t.name}`);
        return { bone, turns: kind === 'quaternion', times: [...t.times], values: [...t.values] };
      }) }];
    }));
    o.scene.remove(a.obj, a.prop); o.actors.delete(`pose-${i}`);
    return { file, scale: a.obj.scale.x, clips: tracks, run };
  });
}

async function openOffice() {
  const { Office3D } = await import('/office3d.js');
  if (office) office.destroy();
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:0;top:0;width:1100px;height:700px;z-index:99';
  document.body.append(box);
  const o = new Office3D(box, {});
  o.dead = true; // frames are drawn by hand
  for (let i = 0; !o.loaded; i++) { if (i > 1200 || o.loadError) throw new Error(o.loadError || 'load timed out'); await new Promise((r) => setTimeout(r, 50)); }
  window.__office = o;
}

// ---- characters: plain float GLBs, without their clips

async function dumpCharacters(out) {
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  await MeshoptDecoder.ready;
  const TYPE = { 5120: ['getInt8', 1, 127], 5121: ['getUint8', 1, 255], 5122: ['getInt16', 2, 32767], 5123: ['getUint16', 2, 65535], 5125: ['getUint32', 4, 1], 5126: ['getFloat32', 4, 1] };
  const SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  const src = path.join(ROOT, 'assets/kenney/characters');
  fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.glb'))) {
    const b = fs.readFileSync(path.join(src, f)), jl = b.readUInt32LE(12), j = JSON.parse(b.subarray(20, 20 + jl)), bin = b.subarray(28 + jl);
    const views = j.bufferViews.map((v) => {
      const m = v.extensions && v.extensions.EXT_meshopt_compression;
      if (!m) return { data: bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength), stride: v.byteStride };
      const data = new Uint8Array(m.count * m.byteStride);
      MeshoptDecoder.decodeGltfBuffer(data, m.count, m.byteStride, bin.subarray(m.byteOffset || 0, (m.byteOffset || 0) + m.byteLength), m.mode, m.filter);
      return { data, stride: v.byteStride || m.byteStride };
    });
    delete j.animations;
    const parts = [], bufferViews = [], accessors = [];
    let size = 0;
    const store = (bytes) => { const pad = (4 - (bytes.length % 4)) % 4; bufferViews.push({ buffer: 0, byteOffset: size, byteLength: bytes.length }); parts.push(bytes, Buffer.alloc(pad)); size += bytes.length + pad; return bufferViews.length - 1; };
    const moved = new Map();
    const use = (i, role = 'float', shift) => {
      const id = `${i} ${role} ${JSON.stringify(shift || null)}`;
      if (moved.has(id)) return moved.get(id);
      const a = j.accessors[i], [get, width, max] = TYPE[a.componentType], n = SIZE[a.type], v = views[a.bufferView], step = (role !== 'index' && v.stride) || n * width;
      const dv = new DataView(v.data.buffer, v.data.byteOffset, v.data.byteLength), data = new (role === 'index' ? Uint32Array : role === 'joints' ? Uint16Array : Float32Array)(a.count * n), lo = Array(n).fill(Infinity), hi = Array(n).fill(-Infinity);
      for (let k = 0; k < a.count; k++) for (let c = 0; c < n; c++) {
        let x = dv[get]((a.byteOffset || 0) + k * step + c * width, true);
        if (a.normalized && a.componentType !== 5126) x = Math.max(-1, x / max);
        if (shift) x = x * (shift.scale ? shift.scale[c] : 1) + (shift.offset ? shift.offset[c] : 0);
        data[k * n + c] = x; lo[c] = Math.min(lo[c], data[k * n + c]); hi[c] = Math.max(hi[c], data[k * n + c]);
      }
      accessors.push({ bufferView: store(Buffer.from(data.buffer)), componentType: role === 'index' ? 5125 : role === 'joints' ? 5123 : 5126, count: a.count, type: a.type, min: lo, max: hi });
      moved.set(id, accessors.length - 1);
      return accessors.length - 1;
    };
    for (const m of j.meshes) for (const p of m.primitives) {
      const base = p.material == null ? null : (j.materials[p.material].pbrMetallicRoughness || {}).baseColorTexture;
      const shift = base && base.extensions && base.extensions.KHR_texture_transform;
      const attributes = {};
      // Tangents and the second UV set are unused, and make SceneKit shade
      // the characters black.
      for (const [k, i] of Object.entries(p.attributes)) if (k !== 'TANGENT' && k !== 'TEXCOORD_1') attributes[k] = use(i, k.startsWith('JOINTS') ? 'joints' : 'float', k === 'TEXCOORD_0' ? shift : undefined);
      p.attributes = attributes;
      if (p.indices != null) p.indices = use(p.indices, 'index');
    }
    for (const s of j.skins || []) if (s.inverseBindMatrices != null) s.inverseBindMatrices = use(s.inverseBindMatrices);
    for (const im of j.images || []) {
      const data = im.uri ? fs.readFileSync(path.join(src, decodeURIComponent(im.uri))) : Buffer.from(views[im.bufferView].data);
      delete im.uri; im.mimeType = im.mimeType || 'image/png'; im.bufferView = store(data);
    }
    for (const m of j.materials || []) { const t = (m.pbrMetallicRoughness || {}).baseColorTexture; if (t) delete t.extensions; }
    delete j.extensionsUsed; delete j.extensionsRequired;
    Object.assign(j, { accessors, bufferViews, buffers: [{ byteLength: size }] });
    let text = Buffer.from(JSON.stringify(j)); text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 32)]);
    const head = Buffer.alloc(20), mid = Buffer.alloc(8);
    head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + text.length + size, 8); head.writeUInt32LE(text.length, 12); head.write('JSON', 16);
    mid.writeUInt32LE(size, 0); mid.write('BIN\0', 4);
    fs.writeFileSync(path.join(out, f), Buffer.concat([head, text, mid, ...parts]));
  }
}

async function main() {
  if (process.argv[2] === '--sources') { console.log(JSON.stringify(sources())); return; }
  const out = process.argv[2];
  if (!out) throw new Error('usage: export-rooms.cjs <new dir>');
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`${out} is not empty`);
  fs.mkdirSync(out, { recursive: true });
  process.env.WMAD_NO_UPDATE_CHECK = '1';
  const { chromium } = require('playwright');
  const { DemoWatcher } = require('../src/demo');
  const { createServer } = require('../src/server');
  const server = createServer(new DemoWatcher(), { demo: true, privacy: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu'] });
  const rooms = [];
  let people;
  try {
    await Promise.all([dumpCharacters(path.join(out, 'characters')), ...['light', 'dark'].map(async (colorScheme) => {
      // Noon, so windows and lights hold their daytime values; the app sets
      // them by the clock anyway.
      const page = await browser.newPage({ viewport: { width: 1100, height: 700 }, deviceScaleFactor: 1, colorScheme });
      await page.addInitScript(() => { const R = Date, noon = new R(2026, 0, 5, 12).getTime(); window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(noon); } static now() { return noon; } }; });
      await page.goto(`http://127.0.0.1:${server.address().port}/?view=office&quality=mid`);
      await page.waitForFunction(() => typeof office !== 'undefined' && office);
      await page.addScriptTag({ path: path.join(ROOT, 'public/office-native-sim.js') });
      await page.evaluate(openOffice);
      if (colorScheme === 'light') people = await page.evaluate(dumpPeople, { clips: CLIPS });
      for (const pods of PODS) {
        const room = await page.evaluate(dumpRoom, { pods });
        const name = `room-${pods}-${colorScheme}`;
        // The picture to hold the native one against: nobody in, same camera.
        const png = await page.evaluate(() => {
          const o = window.__office, c = document.createElement('canvas'), gl = o.gl.domElement;
          o.frame(performance.now()); c.width = gl.width; c.height = gl.height; c.getContext('2d').drawImage(gl, 0, 0);
          return c.toDataURL('image/png').split(',')[1];
        });
        fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify({ ...room, manifest: { ...room.manifest, file: name } }));
        fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(png, 'base64'));
        rooms.push({ file: name, code: room.manifest.code });
        console.log(name, room.manifest.code, `${room.meshes.length} meshes, ${room.textures.length} textures, ${JSON.stringify(room.manifest.parts)}`);
      }
    })]);
  } finally { await browser.close(); server.close(); server.closeAllConnections?.(); }
  if (new Set(rooms.map((r) => r.code)).size !== PODS.length * 2) throw new Error('two rooms share a floor plan code');
  // Written last: a folder without it is an unfinished export.
  fs.writeFileSync(path.join(out, 'export.json'), JSON.stringify({ rooms: rooms.map((r) => r.file).sort(), characters: people, sources: sources() }));
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });

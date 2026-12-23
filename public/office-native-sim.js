// The office's own rules without any drawing, for AgentDeck's native renderer:
// it runs this and office.js in JavaScriptCore and draws the result itself.
// The host supplies the browser bits office.js touches. Its canvas context
// must record: begin() starts a recording, end() returns the calls.
(() => {
  const SCREEN = { thinking: 0x8b6be6, tool: 0x3b8ee0, typing: 0xe0569b, waiting: 0xe09412, error: 0xde4b40 };
  const BUBBLE_STEP_MS = 200; // bubbles animate at the office's calm rate
  // Same hours as skyNow() in web/office3d.js.
  const DAY = { sky: 0xa9d4f2, sun: 1.7, amb: 1.15, night: false };
  const DAWN = { sky: 0xf3c9a8, sun: 1.1, amb: 0.8, night: false };
  const DUSK = { sky: 0xf0a679, sun: 1.0, amb: 0.75, night: false };
  const NIGHT = { sky: 0x1d2747, sun: 0.9, amb: 1.05, night: true };

  class NativeSim extends window.Office {
    constructor(root, opts) {
      super(root, opts);
      this.sentLabels = new Map();
    }

    // Names a floor plan by everything a baked room depends on. The exporter
    // and the app call this same function; a plan nobody baked has no match.
    static planCode(plan, dark) {
      const text = (v) => {
        if (typeof v === 'number') return v.toFixed(4);
        if (Array.isArray(v)) return `[${v.map(text).join()}]`;
        if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => k !== 'taken').sort().map((k) => `${k}:${text(v[k])}`).join()}}`;
        return String(v);
      };
      const s = text([plan.W, plan.D, plan.desks, plan.props, plan.pois, plan.door, plan.windows, plan.posters, plan.pp, !!dark]);
      let a = 0x811c9dc5, b = 0x1b873593;
      for (let i = 0; i < s.length; i++) {
        a = Math.imul(a ^ s.charCodeAt(i), 0x01000193);
        b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995);
        b ^= b >>> 15;
      }
      return [a, b].map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
    }

    roomCode() {
      if (this.codedPlan !== this.plan || this.codedDark !== this.pal.dark) {
        this.codedPlan = this.plan;
        this.codedDark = this.pal.dark;
        this.code = NativeSim.planCode(this.plan, this.pal.dark);
      }
      return this.code;
    }

    // Moves everyone on by dt seconds and says where they are now. The cat is
    // moved too, though nobody draws it: it uses up random numbers, and the
    // browser's office does the same.
    advance(now, dt) {
      this.t = now;
      this.step(dt);
      const people = [];
      for (const p of this.people.values()) {
        const st = this.stateOf(p), yaw = this.facing(p, st), resting = !p.path.length;
        p.pose = st.pose;
        people.push({
          key: p.key, look: p.h % 12, small: !!p.s.subagent, x: p.x, y: p.y, face: yaw, clip: this.clipFor(p, st), pose: st.pose, act: st.act || '',
          sitZ: st.sitZ, head: st.pose === 'lie' ? p.poi.head : 0,
          // The seat's measured height is in the baked room's manifest.
          desk: resting && p.desk ? this.plan.desks.indexOf(p.desk) : -1, poi: resting && p.poi ? this.plan.pois.indexOf(p.poi) : -1,
          hold: st.act === 'coffee' ? 'cup' : st.act === 'water' ? 'water' : st.act === 'read' ? 'book' : '',
        });
      }
      return { room: this.roomCode(), hot: this.walking() || this.playing(), offDuty: this.offDuty > 0 ? `+${this.offDuty} ${this.offDutyLabel}` : '', people };
    }

    // Everything in the room that changes by itself.
    fixtures(wall) {
      const t = this.t / 1000, at = new Map();
      for (const p of this.people.values()) if (p.mode === 'work' && p.desk && !p.path.length) at.set(p.desk, p);
      const screens = this.plan.desks.map((d) => {
        const p = at.get(d), col = p && SCREEN[p.s.status];
        return !col ? [0, 1] : [col, p.s.status === 'thinking' ? 0.5 + 0.35 * Math.sin(t * 3 + p.phase) : 0.8 + 0.2 * Math.sin(t * 9 + p.phase)];
      });
      const leds = [];
      for (let r = 0; r < 7; r++) for (let k = 0; k < 4; k++) leds.push(Math.sin(this.t / (180 + r * 37 + k * 53) + r * k) > 0.2 && r * 4 + k < Math.max(4, this.deskOf.size * 3) ? 1.2 : 0.05);
      const d = new Date(wall), h = d.getHours() + d.getMinutes() / 60;
      return { screens, leds, arcadeHue: (t * 0.05) % 1, sky: h >= 7 && h < 17 ? DAY : h >= 5 && h < 7 ? DAWN : h >= 17 && h < 19 ? DUSK : NIGHT };
    }

    // The ball and the foosball rods, which need every frame.
    games() {
      const t = this.t / 1000, pp = this.plan.pp, k = (this.t / 900) % 2, f = k < 1 ? k : 2 - k;
      return {
        ball: this.pairPlaying('pp') ? [pp.x0 + 0.3 + f * (pp.x1 - pp.x0 - 0.6), 0.8 + Math.abs(Math.sin(f * Math.PI * 2)) * 0.4, pp.y] : null,
        rods: this.pairPlaying('fb') ? Array.from({ length: 6 }, (_, i) => [Math.sin(t * 8 + i) * 0.06, Math.sin(t * 12 + i) * 0.6]) : null,
      };
    }

    // Labels that changed since the last call (all of them with `all`), each
    // drawn around (0, 0), the point above the person's head.
    labels(all) {
      const out = [], t = this.t;
      this.t = Math.floor(t / BUBBLE_STEP_MS) * BUBBLE_STEP_MS;
      try {
        for (const k of this.sentLabels.keys()) if (!this.people.has(k)) this.sentLabels.delete(k);
        for (const p of this.people.values()) {
          const one = this.label1(p), text = JSON.stringify(one);
          if (!all && this.sentLabels.get(p.key) === text) continue;
          this.sentLabels.set(p.key, text);
          out.push({ key: p.key, ...one });
        }
      } finally { this.t = t; }
      return out;
    }

    label1(p) {
      this.ctx.begin();
      const r = this.bubble(p, { x: 0, y: 0, act: this.stateOf(p).act });
      return { ops: this.ctx.end(), boxes: r.boxes, y0: r.y0 };
    }
  }

  window.NativeSim = NativeSim;
})();

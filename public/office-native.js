// The office when AgentDeck draws it: same interface as Office, but the page
// only keeps the toolbar, tooltips and input. The app draws behind the page,
// which turns transparent where the office is.
const FIRST_PICTURE_MS = 5000;
let generation = 0;
let current = null;

const css = document.createElement('style');
css.textContent = 'html.native-office, html.native-office body, html.native-office .office { background: transparent !important; } html.native-office .office { touch-action: none; }';

const send = (m) => window.webkit.messageHandlers.officeNative.postMessage(m);

// Set by the app before the page runs, only where it can draw.
export const nativeAllowed = () => !!(window.__officeNative && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.officeNative);

// Called by the app. Messages meant for an office that is gone are dropped.
window.__officeNativeEvent = (gen, kind, data) => { if (current && current.gen === gen) current.event(kind, data || {}); };

export class NativeOffice {
  constructor(root, { onHover, label, showAgent = true, onFailed } = {}) {
    if (current) current.destroy();
    current = this;
    Object.assign(this, { gen: ++generation, root, label, onHover: onHover || (() => {}), onFailed: onFailed || (() => {}) });
    this.values = { showAgent, offDutyLabel: '', holdKey: null, visible: true };
    this.delegatingLabel = null;
    this.hoverKey = null;
    this.sessions = new Map();
    this.sent = { hold: JSON.stringify({ key: null }) }; // where the app starts
    this.ready = new Promise((ok) => (this.markReady = ok));
    document.head.append(css);
    document.documentElement.classList.add('native-office');
    send({ type: 'mount', gen: this.gen });

    this.theme = matchMedia('(prefers-color-scheme: dark)');
    this.layout = () => { this.measure(); this.watch(); };
    this.ro = new ResizeObserver(this.layout);
    this.ro.observe(root);
    // Focus mode, the empty-list note and the toolbar move the box without
    // resizing it.
    this.ro.observe(document.body);
    addEventListener('resize', this.layout);
    addEventListener('scroll', this.layout, { passive: true, capture: true });
    this.theme.addEventListener('change', this.layout);
    document.addEventListener('visibilitychange', this.layout);

    this.moved = null;
    this.on = {
      pointermove: (e) => { if (!this.moved) requestAnimationFrame(() => this.flush()); this.moved = e; },
      pointerdown: (e) => { if (e.button > 2) return; try { root.setPointerCapture(e.pointerId); } catch { /* already up */ } this.post('down', e); },
      pointerup: (e) => this.post('up', e),
      pointercancel: (e) => this.post('cancel', e),
      pointerleave: (e) => this.post('leave', e),
      contextmenu: (e) => e.preventDefault(),
      wheel: (e) => this.wheel(e, e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1) * (e.ctrlKey ? 10 : 1)),
      // WebKit's trackpad pinch, told as the wheel that zooms as much.
      gesturestart: (e) => { e.preventDefault(); this.pinched = e.scale; },
      gesturechange: (e) => { this.wheel(e, Math.log(e.scale / this.pinched) / Math.log(0.95) * 100); this.pinched = e.scale; },
      gestureend: (e) => e.preventDefault(),
    };
    for (const [k, f] of Object.entries(this.on)) root.addEventListener(k, f, k === 'wheel' ? { passive: false } : undefined);
    this.measure();
  }

  // ---- what the page sets

  get showAgent() { return this.values.showAgent; }
  set showAgent(v) { this.values.showAgent = v; this.options(); }
  get offDutyLabel() { return this.values.offDutyLabel; }
  set offDutyLabel(v) { this.values.offDutyLabel = v; this.options(); }
  get holdKey() { return this.values.holdKey; }
  set holdKey(v) { this.values.holdKey = v; this.tell('hold', { key: v }); }
  setVisible(v) { this.values.visible = v; this.tell('visible', { on: !!v }); this.layout(); }

  update(list) {
    this.sessions = new Map(list.map((s) => [s.key, s]));
    const text = (v) => (v == null ? '' : String(v));
    const slim = list.map((s) => {
      const o = {
        key: s.key, agent: s.agent, status: s.status, tool: s.tool, subagent: s.subagent, parentId: s.parentId, spawnedBy: s.spawnedBy,
        startedAt: s.startedAt, lastEventAt: s.lastEventAt, stage: s.stage, delegating: s.delegating, bgTasks: s.bgTasks,
        // Labels show the tool's name, not its arguments, and the start of
        // a subagent's task.
        activity: s.activity ? s.activity.split(/[:\s]/)[0] : s.activity,
        task: s.subagent && s.task ? text(s.task).replace(/\s+/g, ' ').trim().slice(0, 60) : null,
        // Functions cannot cross over, their answers can.
        label: text(this.label(s)), delegatingText: this.delegatingLabel ? text(this.delegatingLabel(s)) : '',
      };
      // office.js tells "not alive" from "nobody said".
      if ('alive' in s) o.alive = s.alive;
      return o;
    });
    this.hasList = true;
    this.tell('sessions', { json: JSON.stringify(slim) });
    this.watch();
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.timer);
    this.ro.disconnect();
    removeEventListener('resize', this.layout);
    removeEventListener('scroll', this.layout, { capture: true });
    this.theme.removeEventListener('change', this.layout);
    document.removeEventListener('visibilitychange', this.layout);
    for (const [k, f] of Object.entries(this.on)) this.root.removeEventListener(k, f);
    this.root.style.cursor = '';
    send({ type: 'unmount', gen: this.gen });
    if (current === this) { current = null; document.documentElement.classList.remove('native-office'); css.remove(); }
    this.markReady(false);
  }

  // ---- to the app

  // Sends only what changed: render() repeats everything every second.
  tell(type, data) {
    const text = JSON.stringify(data);
    if (this.dead || this.sent[type] === text) return;
    this.sent[type] = text;
    send({ type, gen: this.gen, ...data });
  }

  options() { this.tell('options', { showAgent: this.values.showAgent !== false, offDuty: String(this.values.offDutyLabel || '') }); }

  measure() {
    const r = this.root.getBoundingClientRect(), s = getComputedStyle(this.root), b = parseFloat(s.borderLeftWidth) || 0;
    const colour = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    this.box = { w: Math.max(0, r.width - 2 * b), h: Math.max(0, r.height - 2 * b) };
    this.tell('layout', { x: r.left + b, y: r.top + b, ...this.box, radius: Math.max(0, parseFloat(s.borderTopLeftRadius) - b) || 0, page: colour('--bg'), panel: colour('--panel'), dark: this.theme.matches });
  }

  flush() { const e = this.moved; this.moved = null; if (e && !this.dead) this.post('move', e, true); }
  post(kind, e, flushed) {
    if (!flushed) this.flush(); // keep the order of moves and presses
    send({ type: 'pointer', gen: this.gen, kind, x: e.clientX, y: e.clientY, pans: e.button === 2 || e.shiftKey || e.metaKey || e.ctrlKey, clicks: e.button === 0 });
  }

  wheel(e, dy) {
    e.preventDefault();
    this.flush();
    if (Number.isFinite(dy)) send({ type: 'wheel', gen: this.gen, x: e.clientX, y: e.clientY, dy });
  }

  // The first picture is due five seconds after there is something to draw
  // and somewhere to draw it; time spent hidden does not count.
  watch() {
    if (this.shown || this.dead) return;
    const due = this.hasList && this.values.visible && !this.covered && !document.hidden && this.box.w > 0 && this.box.h > 0;
    if (due && !this.timer) this.timer = setTimeout(() => this.fail('no picture in time'), FIRST_PICTURE_MS);
    else if (!due && this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  // ---- from the app

  event(kind, d) {
    if (kind === 'ready') { this.shown = true; clearTimeout(this.timer); this.markReady(true); }
    else if (kind === 'failed') this.fail(d.reason);
    else if (kind === 'window') { this.covered = !d.on; this.watch(); }
    else if (kind === 'hover') {
      this.hoverKey = d.key || null;
      this.root.style.cursor = d.key ? 'pointer' : 'default';
      this.onHover(d.key ? this.sessions.get(d.key) || null : null, { x: d.x, y: d.y }, d.click);
    }
  }

  fail(reason) {
    if (this.dead) return;
    console.error('native office failed:', reason);
    this.destroy();
    this.onFailed(reason);
  }
}

// The fixed story every office renderer is checked against: who is in the
// office at which second, and what the mouse does. Plain script with no
// imports, so a page, Node and JavaScriptCore can all load this same file.
(() => {
  const AGENTS = ['claude', 'codex', 'gemini', 'muse'];
  const BUSY = ['thinking', 'tool', 'typing', 'waiting', 'error'];
  // Wall clock at second 0: noon, or OFFICE_HOUR for another time of day.
  const START = Date.UTC(2026, 0, 5, 4, 0, 0) + ((globalThis.OFFICE_HOUR ?? 12) - 12) * 3600e3;
  const keyOf = (i) => `${AGENTS[i % 4]}:${i}`;
  const make = (i, status, over = {}) => ({
    key: keyOf(i), id: String(i), agent: AGENTS[i % 4], title: `會話 ${i} session`, status,
    activity: 'Bash: npm test', startedAt: START + i, lastEventAt: START, ...over,
  });
  const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
  // Two subagents of codex:5, who sits far from the desks filled next, so taking
  // the desk nearest the parent differs from taking the first free one. Also
  // one stage line and one session waiting on others.
  const extra = (i) => (i === 3 ? { stage: { n: 2, total: 7, name: 'Review' } }
    : i === 4 ? { delegating: 2, status: 'tool' }
      : i > 7 ? { subagent: true, parentId: '5', spawnedBy: 'codex', task: '補測試' } : {});

  const rosters = [
    [0, [...range(0, 6).map((i) => make(i, BUSY[i % 5])), ...range(10, 15).map((i) => make(i, 'done')), make(15, 'idle'), make(16, 'idle')]],
    [40, [...range(0, 10).map((i) => make(i, BUSY[(i + 1) % 5], extra(i))), ...range(10, 14).map((i) => make(i, 'done'))]],
    [80, range(0, 21).map((i) => make(i, BUSY[(i + 2) % 5]))],
    [110, [make(0, 'thinking'), make(1, 'thinking'), ...range(10, 20).map((i) => make(i, i % 3 ? 'done' : 'idle'))]],
    // With `alive` present, only the living stay.
    [215, [make(0, 'tool', { alive: true }), make(1, 'typing', { alive: false }), ...range(10, 14).map((i) => make(i, 'done', { alive: i !== 12 }))]],
    [235, []],
  ];
  const mouse = [[60, { hoverKey: keyOf(10) }], [70, { hoverKey: null, holdKey: keyOf(11) }], [78, { holdKey: null }]];

  globalThis.OfficeScenario = {
    START, FPS: 10, SECONDS: 250, SEED: 2, TIME_ZONE: 'Asia/Taipei', rosters, mouse,
    pictures: [35, 60, 100, 150, 200, 230],
    label: (s) => s.title,
    delegatingLabel: (s) => `waiting ${s.delegating || s.bgTasks}`,
    // Small seeded generator (mulberry32) to stand in for Math.random.
    random(seed) {
      return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    },
    // Canvas context that writes down its calls with their types kept. Values
    // set while saved/restored are tracked so each recording stands alone.
    recorder() {
      const DEFAULTS = {
        globalAlpha: 1, fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1, font: '10px sans-serif',
        textAlign: 'start', textBaseline: 'alphabetic', imageSmoothingEnabled: true, imageSmoothingQuality: 'low',
      };
      const CALLS = ['arc', 'arcTo', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'fill', 'stroke', 'fillText', 'drawImage'];
      let state, stack, ops, measure;
      const c = {
        begin(fn) { measure = fn; state = { ...DEFAULTS }; stack = []; ops = []; },
        end() { if (stack.length) throw new Error('label recording left save() open'); return ops; },
        save() { stack.push({ ...state }); ops.push(['save']); },
        restore() { if (stack.length) state = stack.pop(); ops.push(['restore']); },
        measureText: (t) => ({ width: measure(state.font, t) }),
      };
      for (const k of CALLS) c[k] = (...a) => { ops.push([k, ...a.map((x) => (x && typeof x === 'object' ? { image: String(x.src).replace(/^https?:\/\/[^/]+/, '') } : x))]); };
      return new Proxy(c, {
        get(o, k) { if (k in o) return o[k]; if (k in state) return state[k]; throw new Error(`label used an unknown canvas feature: ${String(k)}`); },
        set(o, k, v) {
          if (!(k in state)) throw new Error(`label set an unknown canvas property: ${String(k)}`);
          if (state[k] !== v) { state[k] = v; ops.push(['=', k, v]); }
          return true;
        },
      });
    },
  };
})();

import rough from 'https://cdn.jsdelivr.net/npm/roughjs@4.6.6/bundled/rough.esm.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (n, a = {}) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); return e; };
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/* <deck-overlay width height [active]> : SVG layer, shared coordinate space.
   Items: {t:'pen'|'line'|'rect'|'ellipse'|'pin', c, s(seed), p:[[x,y],...], k, text}
   Same item + same seed => same rough.js output on every client. */
class DeckOverlay extends HTMLElement {
  tool = 'pen'; color = '#e03131'; items = []; draft = null;
  connectedCallback() {
    const w = this.getAttribute('width') || 960, h = this.getAttribute('height') || 700;
    const r = this.attachShadow({ mode: 'open' });
    r.innerHTML = `<style>:host{position:fixed;inset:0;z-index:20;pointer-events:none}
      :host([active]){pointer-events:auto;cursor:crosshair} svg{width:100%;height:100%;touch-action:none}</style>`;
    this.svg = el('svg', { viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: 'xMidYMid meet' });
    this.layer = el('g');
    this.draftLayer = el('g');
    this.svg.append(this.layer, this.draftLayer);
    r.append(this.svg);
    this.rc = rough.svg(this.svg);
    this.svg.addEventListener('pointerdown', e => this.down(e));
    this.svg.addEventListener('pointermove', e => this.move(e));
    this.svg.addEventListener('pointerup', () => this.up());
    this.svg.addEventListener('pointercancel', () => { this.draft = null; this.paintDraft(); });
  }
  pt(e) {   // client px -> viewBox units, honouring preserveAspectRatio
    const p = this.svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY;
    const q = p.matrixTransform(this.svg.getScreenCTM().inverse());
    return [Math.round(q.x), Math.round(q.y)];
  }
  down(e) {
    if (!this.hasAttribute('active')) return;
    this.svg.setPointerCapture(e.pointerId);
    this.draft = { t: this.tool, c: this.color, s: (Math.random() * 2 ** 31) | 0, p: [this.pt(e)] };
  }
  move(e) {
    const d = this.draft; if (!d || d.t === 'note' || d.t === 'question') return;
    const q = this.pt(e);
    if (d.t === 'pen') { const l = d.p.at(-1); if (Math.hypot(q[0] - l[0], q[1] - l[1]) <= 2) return; d.p.push(q); }
    else d.p[1] = q;
    this.paintDraft();
  }
  up() {
    const d = this.draft; this.draft = null; this.paintDraft(); if (!d) return;
    let item;
    if (d.t === 'note' || d.t === 'question') {
      const text = prompt(d.t === 'note' ? 'Note (private):' : 'Question for the presenter:');
      if (!text?.trim()) return;
      item = { t: 'pin', k: d.t, c: d.c, s: d.s, p: [d.p[0]], text: text.trim().slice(0, 300) };
    } else if (d.p.length < 2) return;
    else item = d;
    this.items.push(item);
    const n = this.node(item); if (n) this.layer.append(n);
    this.dispatchEvent(new CustomEvent('item', { detail: item }));
  }
  show(items) { this.items = [...items]; this.paintItems(); }
  paintItems() { this.layer.replaceChildren(...this.items.map(i => this.node(i)).filter(Boolean)); }
  paintDraft() { const n = this.draft && this.node(this.draft); this.draftLayer.replaceChildren(...(n ? [n] : [])); }
  node(i) {
    const [a, b] = i.p, o = { stroke: i.c, strokeWidth: 3, roughness: 1.4, seed: i.s };
    switch (i.t) {
      case 'pen': return el('path', { d: 'M' + i.p.map(q => q.join(',')).join('L'), fill: 'none', stroke: i.c, 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      case 'line': return b && this.rc.line(a[0], a[1], b[0], b[1], o);
      case 'rect': return b && this.rc.rectangle(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), o);
      case 'ellipse': return b && this.rc.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), o);
      case 'pin': {
        const g = el('g'), q = i.k === 'question';
        g.append(el('circle', { cx: a[0], cy: a[1], r: 14, fill: q ? '#f08c00' : '#1c7ed6' }));
        const m = el('text', { x: a[0], y: a[1] + 5, 'text-anchor': 'middle', fill: '#fff', 'font-size': 16 }); m.textContent = q ? '?' : '✎';
        const t = el('text', { x: a[0] + 22, y: a[1] + 5, 'font-size': 18, fill: '#222', stroke: '#fff', 'stroke-width': 4, 'paint-order': 'stroke', 'font-family': 'sans-serif' });
        t.textContent = i.text;   // textContent: untrusted viewer text never touches innerHTML
        g.append(m, t); return g;
      }
    }
  }
}

/* Shared plumbing: SSE subscription, Reveal sync, per-slide overlay content. */
class DeckBase extends HTMLElement {
  role = 'viewer'; strokes = {}; key = '0.0';
  style_ = `:host{font:14px system-ui,sans-serif;color:var(--ui-fg,#222)}
    .bar{position:fixed;z-index:30;display:flex;gap:2px;align-items:center;padding:4px;background:var(--ui-bg,#fffe);color:var(--ui-fg,#222);backdrop-filter:blur(6px);border:1px solid var(--ui-bd,#0002);border-radius:999px;box-shadow:0 2px 10px #0003}
    .bar button,.bar label{all:unset;box-sizing:border-box;position:relative;width:36px;height:36px;display:grid;place-items:center;border-radius:50%;font-size:18px;cursor:pointer}
    .bar button:hover,.bar label:hover{background:var(--ui-hover,#0001)}
    .bar button[aria-pressed=true]{background:#d0ebff;color:#111;outline:2px solid #1c7ed6;outline-offset:-2px}
    .bar button:focus-visible,.bar label:focus-within{outline:2px solid #1c7ed6;outline-offset:-2px}
    .bar input[type=color]{position:absolute;inset:0;opacity:0;cursor:pointer}
    .sep{width:1px;height:20px;background:var(--ui-sep,#0003);margin:0 4px}
    .bar button:disabled{opacity:.4;cursor:wait}
    .qh{display:flex;justify-content:space-between;align-items:center;margin-top:6px}
    #cq{font:12px system-ui,sans-serif;padding:2px 6px;cursor:pointer;background:transparent;color:inherit;border:1px solid var(--ui-bd,#888);border-radius:4px}
    #n,#l{font-size:13px}`;
  async connectedCallback() {
    this.root = this.attachShadow({ mode: 'open' });
    await new Promise(r => (Reveal.isReady() ? r() : Reveal.on('ready', r)));
    const { width, height } = Reveal.getConfig();
    this.ov = document.createElement('deck-overlay');
    this.ov.setAttribute('width', width); this.ov.setAttribute('height', height);
    this.root.innerHTML = `<style>${this.style_}</style>`;
    this.root.append(this.ov);
    this.build();
    this.es = new EventSource('/events?' + new URLSearchParams({ role: this.role }));
    for (const t of ['state', 'pos', 'item', 'edit', 'question', 'clear-questions', 'cmd']) this.es.addEventListener(t, e => this.on(t, JSON.parse(e.data)));
  }
  extra() { return []; }
  wireTools(bar) {
    bar.addEventListener('click', e => {
      const b = e.target.closest('button[data-t]'); if (!b) return;
      const on = b.getAttribute('aria-pressed') !== 'true';
      bar.querySelectorAll('button[data-t]').forEach(x => x.setAttribute('aria-pressed', 'false'));
      b.setAttribute('aria-pressed', on); this.ov.toggleAttribute('active', on);
      if (on) this.ov.tool = b.dataset.t;
    });
    const tb = bar.querySelector('#th');
    if (tb && window.deckTheme) {
      const sync = () => {
        const dark = window.deckTheme.isDark();
        tb.textContent = dark ? '☀️' : '🌙';
        tb.title = tb.ariaLabel = dark ? 'Switch to light theme' : 'Switch to dark theme';
      };
      sync();
      tb.onclick = () => { window.deckTheme.toggle(); sync(); };
    }
  }
  refresh() { this.ov.show([...(this.strokes[this.key] || []), ...this.extra(this.key)]); }
  jump({ h, v }) { this.key = `${h}.${v}`; this.refresh(); }
  on(t, d) {
    if (t === 'state') { this.strokes = d.strokes; this.q = d.q || {}; Reveal.slide(d.pos.h, d.pos.v, d.pos.f ?? -1); this.jump(d.pos); }
    else if (t === 'item') { (this.strokes[d.key] ??= []).push(d.item); if (d.key === this.key) this.refresh(); }
    else if (t === 'edit') { if (d.op === 'undo') this.strokes[d.key]?.pop(); else this.strokes[d.key] = []; if (d.key === this.key) this.refresh(); }
  }
}

/* <deck-viewer>: follows the presenter, may pin private notes and public questions. */
class DeckViewer extends DeckBase {
  mine = (() => { try { return JSON.parse(localStorage.getItem('deck:mine')) || {}; } catch { return {}; } })();
  extra(k) { return this.mine[k] || []; }
  build() {
    Reveal.configure({ controls: false, keyboard: false, touch: false, progress: false, overview: false, help: false });
    const bar = document.createElement('div'); bar.className = 'bar'; bar.style.cssText = 'right:8px;bottom:8px';
    bar.innerHTML = `<button data-t="note" aria-pressed="false" title="Private note" aria-label="Private note">📝</button>
      <button data-t="question" aria-pressed="false" title="Ask the presenter" aria-label="Ask the presenter">❓</button>
      <span class="sep"></span><button id="th" title="Switch to dark theme" aria-label="Switch to dark theme">🌙</button>`;
    this.root.append(bar);
    this.wireTools(bar);
    this.ov.addEventListener('item', e => {
      const item = e.detail; (this.mine[this.key] ??= []).push(item);
      try { localStorage.setItem('deck:mine', JSON.stringify(this.mine)); } catch {}
      if (item.k === 'question') post('/question', { key: this.key, item });
    });
  }
  on(t, d) { super.on(t, d); if (t === 'pos') { Reveal.slide(d.h, d.v, d.f ?? -1); this.jump(d); } }
}

/* <deck-presenter>: authority on position; draws, reads notes, collects questions. */
class DeckPresenter extends DeckBase {
  role = 'presenter'; q = {};
  extra(k) { return this.q[k] || []; }
  build() {
    const bar = document.createElement('div'); bar.className = 'bar'; bar.style.cssText = 'left:8px;bottom:8px';
    const tools = [['pen', '✏️', 'Pen'], ['line', '📏', 'Line'], ['rect', '⬜', 'Rectangle'], ['ellipse', '⭕', 'Ellipse']];
    bar.innerHTML = tools.map(([t, i, n]) => `<button data-t="${t}" aria-pressed="false" title="${n}" aria-label="${n}">${i}</button>`).join('') +
      `<span class="sep"></span><label title="Colour"><span aria-hidden="true">🎨</span><input id="c" type="color" value="#e03131" aria-label="Colour"></label>
       <span class="sep"></span><button id="u" title="Undo" aria-label="Undo">↩️</button><button id="x" title="Clear this slide" aria-label="Clear this slide">🗑️</button>
       <span class="sep"></span><button id="ep" title="Export PDF with drawings (Shift: text PDF, no drawings)" aria-label="Export PDF">📄</button><button id="ex" title="Export PowerPoint with notes" aria-label="Export PowerPoint">🎞️</button>
       <span class="sep"></span><button id="th" title="Switch to dark theme" aria-label="Switch to dark theme">🌙</button>`;
    const panel = document.createElement('aside'); panel.style.cssText = 'position:fixed;z-index:30;right:8px;top:8px;width:300px;max-height:90vh;overflow:auto;padding:8px;background:var(--ui-panel,#fffd);color:var(--ui-fg,#222);border:1px solid var(--ui-bd,#888);border-radius:4px';
    panel.innerHTML = '<b>Notes</b><div id="n"></div><div class="qh"><b>Questions</b><button id="cq" title="Clear all questions">Clear</button></div><ol id="l"></ol>';
    this.root.append(bar, panel);
    const $ = s => this.root.querySelector(s);
    this.wireTools(bar);
    const swatch = () => ($('label').style.boxShadow = `inset 0 -4px 0 ${this.ov.color}`);
    $('#c').oninput = e => { this.ov.color = e.target.value; swatch(); };
    swatch();
    $('#u').onclick = () => { this.strokes[this.key]?.pop(); this.refresh(); post('/edit', { key: this.key, op: 'undo' }); };
    $('#x').onclick = () => { this.strokes[this.key] = []; this.refresh(); post('/edit', { key: this.key, op: 'clear' }); };
    $('#cq').onclick = () => { this.q = {}; this.refresh(); this.listQ(); post('/edit', { op: 'clear-questions' }); };
    const download = async (btn, path, name) => {
      const icon = btn.textContent; btn.disabled = true; btn.textContent = '⏳';
      try {
        const r = await fetch(path);
        if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
        const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      } catch (err) { alert(`Export failed: ${err.message}`); }
      finally { btn.disabled = false; btn.textContent = icon; }
    };
    const tq = () => (window.deckTheme?.isDark() ? 'theme=dark' : '');
    $('#ep').onclick = e => {
      const q = [e.shiftKey ? 'vector=1' : '', tq()].filter(Boolean).join('&');
      download(e.currentTarget, '/export.pdf' + (q ? `?${q}` : ''), 'deck.pdf');
    };
    $('#ex').onclick = e => download(e.currentTarget, '/export.pptx' + (tq() ? `?${tq()}` : ''), 'deck.pptx');
    this.ov.addEventListener('item', e => {
      (this.strokes[this.key] ??= []).push(e.detail);
      post('/item', { key: this.key, item: e.detail });
    });
    const sync = () => {
      const i = Reveal.getIndices();
      this.jump(i); post('/pos', i);
      // getSlideNotes returns the author's own markup; trusted, so innerHTML.
      $('#n').innerHTML = Reveal.getSlideNotes() || '<i>none</i>';
    };
    for (const ev of ['slidechanged', 'fragmentshown', 'fragmenthidden']) Reveal.on(ev, sync);
    this.listQ = () => {
      $('#l').replaceChildren(...Object.entries(this.q).flatMap(([k, a]) => a.map(i => {
        const li = document.createElement('li'); li.textContent = `[${k}] ${i.text}`; return li;
      })));
    };
    this.sync = sync;
  }
  on(t, d) {
    super.on(t, d);
    if (t === 'state') { this.sync(); this.listQ(); }
    if (t === 'question') { (this.q[d.key] ??= []).push(d.item); if (d.key === this.key) this.refresh(); this.listQ(); }
    if (t === 'clear-questions') { this.q = {}; this.refresh(); this.listQ(); }
    if (t === 'cmd') Reveal[d.cmd]();
  }
}

customElements.define('deck-overlay', DeckOverlay);
customElements.define('deck-viewer', DeckViewer);
customElements.define('deck-presenter', DeckPresenter);

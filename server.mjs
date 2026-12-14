// Zero-dependency relay: SSE downstream (server -> clients), POST/GET upstream.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = +process.env.PORT || 3000;
const TOKEN = process.env.PRESENTER_TOKEN || 'dev';   // change it; serve over TLS
const ROOT = resolve(fileURLToPath(new URL('./public/', import.meta.url)));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.md': 'text/markdown', '.css': 'text/css' };
const KEY = /^\d{1,3}\.\d{1,3}$/;                     // slide key "h.v"
const clients = new Set();
let exporting = false;                                  // one Chromium at a time
const state = { pos: { h: 0, v: 0 }, strokes: {}, q: {} };

const emit = (ev, data, role) => {
  const msg = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) if (!role || c.role === role) c.res.write(msg);
};
const readJson = req => new Promise((ok, no) => {
  let s = '';
  req.on('data', d => { s += d; if (s.length > 1e6) { no(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { no(e); } });
});

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const presenter = (u.searchParams.get('token') || req.headers['x-token']) === TOKEN;
  const end = (code, msg = '') => (res.writeHead(code, msg ? { 'content-type': 'text/plain' } : {}), res.end(msg));
  try {
    if (u.pathname === '/events') {
      const role = u.searchParams.get('role') === 'presenter' && presenter ? 'presenter' : 'viewer';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const c = { res, role };
      clients.add(c); req.on('close', () => clients.delete(c));
      return void res.write(`event: state\ndata: ${JSON.stringify({ ...state, q: role === 'presenter' ? state.q : {} })}\n\n`);
    }
    if (u.pathname === '/export.pdf' || u.pathname === '/export.pptx') {   // read-only, so GET is the right verb
      if (!presenter) return end(401);
      if (exporting) return end(429, 'export already running\n');
      const kind = u.pathname.endsWith('pdf') ? 'pdf' : 'pptx';
      let exportDeck;
      try { ({ exportDeck } = await import('./export.mjs')); }
      catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND') return end(501, 'export needs: npm install (puppeteer-core, pptxgenjs) and Chromium\n'); throw e; }
      exporting = true;
      try {
        const buf = await exportDeck(kind, { port: PORT, strokes: structuredClone(state.strokes), vector: u.searchParams.has('vector') });
        res.writeHead(200, {
          'content-type': kind === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'content-disposition': `attachment; filename="deck.${kind}"`, 'content-length': buf.length });
        return void res.end(buf);
      } finally { exporting = false; }
    }
    if (req.method === 'POST') {
      const b = await readJson(req);
      if (u.pathname === '/question') {          // anyone may ask; server rebuilds the item
        const [x, y] = b.item?.p?.[0] ?? [];
        if (!KEY.test(b.key) || !Number.isFinite(x) || !Number.isFinite(y) || typeof b.item.text !== 'string') return end(400);
        const item = { t: 'pin', k: 'question', p: [[x, y]], text: b.item.text.slice(0, 300) };
        (state.q[b.key] ??= []).push(item);
        emit('question', { key: b.key, item }, 'presenter');
        return end(204);
      }
      if (!presenter) return end(401);
      if (u.pathname === '/cmd') {                // remote control: the presenter's Reveal owns fragment logic
        if (!['next', 'prev'].includes(b.cmd)) return end(400);
        emit('cmd', { cmd: b.cmd }, 'presenter');
      } else if (u.pathname === '/pos') {
        state.pos = { h: +b.h || 0, v: +b.v || 0, f: Number.isInteger(b.f) ? b.f : undefined };
        emit('pos', state.pos, 'viewer');
      } else if (u.pathname === '/item' && KEY.test(b.key)) {
        (state.strokes[b.key] ??= []).push(b.item);
        emit('item', { key: b.key, item: b.item }, 'viewer');
      } else if (u.pathname === '/edit' && KEY.test(b.key)) {
        if (b.op === 'undo') state.strokes[b.key]?.pop(); else state.strokes[b.key] = [];
        emit('edit', { key: b.key, op: b.op }, 'viewer');
      } else return end(404);
      return end(204);
    }
    const p = resolve(ROOT, '.' + (u.pathname === '/' ? '/index.html' : u.pathname));
    if (!p.startsWith(ROOT + sep)) return end(403);
    const body = await readFile(p);   // read first: a miss must still be able to send 404
    res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) {
    console.error(req.method, u.pathname, e.code || e.message);   // visible in `docker logs` / the terminal
    if (res.headersSent) return res.end();
    end(e.code === 'ENOENT' ? 404 : e.code === 'EACCES' ? 403 : 400, `${e.code || 'error'}: ${u.pathname}\n`);
  }
}).listen(PORT, () => console.log(`viewer:    http://localhost:${PORT}/\npresenter: http://localhost:${PORT}/?token=${TOKEN}`));

// Zero-dependency relay: SSE downstream (server -> clients), POST/GET upstream.
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('./public/', import.meta.url)));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const KEY = /^\d{1,3}\.\d{1,3}$/;                     // slide key "h.v"
const MAX_BODY = 1e6;
const MAX_Q_TOTAL = 200;
const MAX_Q_SLIDE = 30;
const HEARTBEAT_MS = 25000;

const sameToken = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

const cookieToken = req => {
  const h = req.headers.cookie;
  if (!h) return '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === 'deck_token') {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
};

const isFenceClose = (line, fence) => {
  const t = line.trim();
  return t.length >= fence.length && t.startsWith(fence[0].repeat(fence.length)) && t.replaceAll(fence[0], '') === '';
};

export function stripNotes(md) {
  const out = [];
  let fence = '', inNotes = false;
  for (const line of md.split(/\r?\n/)) {
    if (fence) {
      out.push(line);
      if (isFenceClose(line, fence)) fence = '';
      continue;
    }
    const fm = !inNotes && line.match(/^\s*(`{3,}|~{3,})/);
    if (fm) { fence = fm[1]; out.push(line); continue; }
    if (/^\s*---+\s*$/.test(line) || /^\s*--\s*$/.test(line)) {
      if (inNotes) { out.push(''); inNotes = false; }
      out.push(line);
      continue;
    }
    if (inNotes) continue;
    if (/^notes?:/i.test(line)) { inNotes = true; continue; }
    out.push(line);
  }
  const stripHtmlNotes = s => s.replace(/<aside\b[^>]*\bclass\s*=\s*["']?[^"'>]*\bnotes\b[^"'>]*["']?[^>]*>[\s\S]*?<\/aside>/gi, '');
  let htmlFence = '', buf = '', res = '';
  for (const line of out) {
    if (htmlFence) {
      res += line + '\n';
      if (isFenceClose(line, htmlFence)) htmlFence = '';
      continue;
    }
    const fm = line.match(/^\s*(`{3,}|~{3,})/);
    if (fm) {
      res += stripHtmlNotes(buf); buf = '';
      htmlFence = fm[1]; res += line + '\n';
    } else buf += line + '\n';
  }
  res += stripHtmlNotes(buf);
  return res.replace(/\n$/, '');
}

const readJson = req => new Promise((ok, no) => {
  let s = '', done = false;
  const fail = (msg, status = 400) => {
    if (done) return;
    done = true;
    no(Object.assign(new Error(msg), { status }));
  };
  req.setEncoding('utf8');
  req.on('data', d => {
    if (done) return;
    s += d;
    if (Buffer.byteLength(s) > MAX_BODY) { req.pause(); fail('too big', 413); }
  });
  req.on('error', e => fail(e.message, 400));
  req.on('aborted', () => fail('aborted', 400));
  req.on('end', () => {
    if (done) return;
    done = true;
    try {
      const v = s ? JSON.parse(s) : {};
      if (!v || typeof v !== 'object' || Array.isArray(v)) no(Object.assign(new Error('bad json'), { status: 400 }));
      else ok(v);
    } catch (e) { no(Object.assign(e, { status: 400 })); }
  });
});

export function createDeckServer({
  token = process.env.PRESENTER_TOKEN || randomBytes(16).toString('hex'),
  root = DEFAULT_ROOT,
  heartbeatMs = HEARTBEAT_MS,
  exporter,
} = {}) {
  const ROOT = resolve(root);
  const clients = new Set();
  let exporting = false;                                // one Chromium at a time
  const state = { pos: { h: 0, v: 0, f: -1 }, strokes: {}, q: {} };

  const send = (c, msg) => {
    try { c.res.write(msg); }
    catch { clients.delete(c); c.res.destroy(); }
  };
  const emit = (ev, data, role) => {
    const msg = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of [...clients]) if (!role || c.role === role) send(c, msg);
  };
  const qTotal = () => Object.values(state.q).reduce((n, a) => n + a.length, 0);

  const server = http.createServer(async (req, res) => {
    let pathname = req.url || '/';
    const end = (code, msg = '', extra = {}) => (
      res.writeHead(code, { ...(msg ? { 'content-type': 'text/plain' } : {}), ...extra }),
      res.end(msg)
    );
    try {
      const u = new URL(req.url, 'http://x');
      pathname = u.pathname;
      const qToken = u.searchParams.get('token');
      const presenter = sameToken(req.headers['x-token'], token) || sameToken(cookieToken(req), token) || sameToken(qToken, token);

      if (req.method === 'GET' && u.pathname === '/' && u.searchParams.has('token')) {
        if (!sameToken(qToken, token)) return end(401, 'invalid presenter token\n');
        const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
        u.searchParams.delete('token');
        const qs = u.searchParams.toString();
        res.writeHead(302, {
          'set-cookie': `deck_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/${secure}`,
          'cache-control': 'no-store',
          location: u.pathname + (qs ? `?${qs}` : ''),
        });
        return void res.end();
      }
      if (u.pathname === '/role') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return void res.end(JSON.stringify({ role: presenter ? 'presenter' : 'viewer' }));
      }
      if (u.pathname === '/events') {
        const role = u.searchParams.get('role') === 'presenter' && presenter ? 'presenter' : 'viewer';
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const c = { res, role };
        const drop = () => clients.delete(c);
        clients.add(c);
        res.on('close', drop);
        res.on('error', drop);
        send(c, `event: state\ndata: ${JSON.stringify({ ...state, q: role === 'presenter' ? state.q : {} })}\n\n`);
        return;
      }
      if (u.pathname === '/export.pdf' || u.pathname === '/export.pptx') {   // read-only, so GET is the right verb
        if (!presenter) return end(401);
        if (exporting) return end(429, 'export already running\n');
        const kind = u.pathname.endsWith('pdf') ? 'pdf' : 'pptx';
        exporting = true;
        try {
          let exportDeck = exporter;
          if (!exportDeck) {
            try { ({ exportDeck } = await import('./export.mjs')); }
            catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND') return end(501, 'export needs: npm install (puppeteer-core, pptxgenjs) and Chromium\n'); throw e; }
          }
          const port = server.address()?.port || +process.env.PORT || 3000;
          const buf = await exportDeck(kind, {
            port, token, strokes: structuredClone(state.strokes),
            vector: u.searchParams.has('vector'),
            theme: u.searchParams.get('theme') === 'dark' ? 'dark' : 'light',
          });
          res.writeHead(200, {
            'content-type': kind === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            'content-disposition': `attachment; filename="deck.${kind}"`, 'content-length': buf.length });
          return void res.end(buf);
        } finally { exporting = false; }
      }
      if (req.method === 'POST') {
        if (u.pathname === '/question') {          // anyone may ask; server rebuilds the item
          const b = await readJson(req);
          const pt = Array.isArray(b.item?.p?.[0]) ? b.item.p[0] : [];
          const [x, y] = pt;
          const text = typeof b.item?.text === 'string' ? b.item.text.trim().slice(0, 300) : '';
          if (!KEY.test(b.key) || !Number.isFinite(x) || !Number.isFinite(y) || !text) return end(400);
          if (qTotal() >= MAX_Q_TOTAL || (state.q[b.key]?.length || 0) >= MAX_Q_SLIDE) return end(429, 'too many questions\n');
          const item = { t: 'pin', k: 'question', p: [[x, y]], text };
          (state.q[b.key] ??= []).push(item);
          emit('question', { key: b.key, item }, 'presenter');
          return end(204);
        }
        if (!presenter) return end(401);
        const b = await readJson(req);
        if (u.pathname === '/cmd') {                // remote control: the presenter's Reveal owns fragment logic
          if (!['next', 'prev'].includes(b.cmd)) return end(400);
          emit('cmd', { cmd: b.cmd }, 'presenter');
        } else if (u.pathname === '/pos') {
          state.pos = { h: +b.h || 0, v: +b.v || 0, f: Number.isInteger(b.f) ? b.f : -1 };
          emit('pos', state.pos, 'viewer');
        } else if (u.pathname === '/item' && KEY.test(b.key)) {
          (state.strokes[b.key] ??= []).push(b.item);
          emit('item', { key: b.key, item: b.item }, 'viewer');
        } else if (u.pathname === '/edit' && b.op === 'clear-questions') {
          state.q = {};
          emit('clear-questions', {}, 'presenter');
        } else if (u.pathname === '/edit' && KEY.test(b.key)) {
          if (b.op === 'undo') state.strokes[b.key]?.pop(); else state.strokes[b.key] = [];
          emit('edit', { key: b.key, op: b.op }, 'viewer');
        } else return end(404);
        return end(204);
      }
      const p = resolve(ROOT, '.' + (u.pathname === '/' ? '/index.html' : u.pathname));
      if (!p.startsWith(ROOT + sep)) return end(403);
      let body;
      try { body = await readFile(p); }
      catch (e) {
        if (e.code === 'ENOENT' || e.code === 'EISDIR') return end(404, `not found: ${pathname}\n`);
        if (e.code === 'EACCES') return end(403, `forbidden: ${pathname}\n`);
        throw e;
      }
      const headers = { 'content-type': MIME[extname(p)] || 'application/octet-stream' };
      if (u.pathname === '/slides.md') {
        headers['cache-control'] = 'no-store';
        if (!presenter) body = Buffer.from(stripNotes(body.toString('utf8')));
      }
      res.writeHead(200, headers);
      res.end(body);
    } catch (e) {
      console.error(req.method, pathname, e.code || e.message);   // visible in `docker logs` / the terminal
      if (res.headersSent) return res.end();
      const code = e.code === 'ERR_INVALID_URL' ? 400 : (e.status || 500);
      end(code, `${e.code || 'error'}: ${pathname}\n`, code === 413 ? { connection: 'close' } : {});
    }
  });

  const heartbeat = heartbeatMs > 0
    ? setInterval(() => { for (const c of [...clients]) send(c, ': \n\n'); }, heartbeatMs).unref()
    : null;
  server.on('close', () => { if (heartbeat) clearInterval(heartbeat); });

  return { server, token, state, clients };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const PORT = +process.env.PORT || 3000;
  const { server, token } = createDeckServer();
  server.listen(PORT, () => console.log(`viewer:    http://localhost:${PORT}/\npresenter: http://localhost:${PORT}/?token=${token}`));
}

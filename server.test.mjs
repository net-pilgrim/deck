import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeckServer, stripNotes } from './server.mjs';

async function start(opts = {}) {
  const ctx = createDeckServer({ token: 'secret-token', heartbeatMs: 0, ...opts });
  await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
  const { port } = ctx.server.address();
  return { ...ctx, base: `http://127.0.0.1:${port}`, port, close: () => new Promise(r => ctx.server.close(r)) };
}

function openSse(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, res => {
      const chunks = [];
      let buf = '';
      const events = [];
      const waiters = [];
      const notify = () => { while (waiters.length) waiters.shift()(); };
      res.setEncoding('utf8');
      res.on('data', d => {
        chunks.push(d);
        buf += d;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (raw.startsWith(':')) events.push({ comment: raw });
          else {
            const ev = raw.match(/^event: (.+)$/m)?.[1];
            const data = raw.match(/^data: (.+)$/m)?.[1];
            if (ev) events.push({ event: ev, data: JSON.parse(data) });
          }
        }
        notify();
      });
      const waitFor = (pred, ms = 1500) => new Promise((ok, no) => {
        const hit = events.find(pred);
        if (hit) return ok(hit);
        const timer = setTimeout(() => no(new Error('SSE timeout')), ms);
        const check = () => {
          const found = events.find(pred);
          if (found) { clearTimeout(timer); ok(found); }
          else waiters.push(check);
        };
        waiters.push(check);
      });
      resolve({ res, events, waitFor, close: () => req.destroy() });
    });
    req.on('error', reject);
  });
}

test('default token is random and never "dev"', () => {
  const prev = process.env.PRESENTER_TOKEN;
  delete process.env.PRESENTER_TOKEN;
  try {
    const a = createDeckServer({ heartbeatMs: 0 });
    const b = createDeckServer({ heartbeatMs: 0 });
    assert.match(a.token, /^[0-9a-f]{32}$/);
    assert.notEqual(a.token, 'dev');
    assert.notEqual(a.token, b.token);
  } finally {
    if (prev !== undefined) process.env.PRESENTER_TOKEN = prev;
  }
});

test('stripNotes removes Note: blocks and HTML notes while keeping code fences and separators', () => {
  const md = [
    '# Slide 1',
    'Body',
    'Note: secret line 1',
    'secret line 2',
    '---',
    '# Slide 2',
    '```md',
    'Note: inside code block',
    '<aside class="notes">inside code</aside>',
    '```',
    '<aside class="notes">hidden html note</aside>',
  ].join('\n');
  const stripped = stripNotes(md);
  assert.doesNotMatch(stripped, /secret line/);
  assert.doesNotMatch(stripped, /hidden html note/);
  assert.match(stripped, /Note: inside code block/);
  assert.match(stripped, /\n\n---/);
});

test('malformed URL returns 400 without crashing the server', async () => {
  const s = await start();
  try {
    const raw = await new Promise((resolve, reject) => {
      const sock = net.connect(s.port, '127.0.0.1', () => {
        sock.write('GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      let out = '';
      sock.setEncoding('utf8');
      sock.on('data', d => { out += d; });
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    // Server is still alive after bad request
    const ok = await fetch(`${s.base}/role`);
    assert.equal(ok.status, 200);
  } finally {
    await s.close();
  }
});

test('auth cookie redirect, role endpoint, and speaker-note stripping', async () => {
  const s = await start();
  try {
    // Viewer sees viewer role and stripped notes
    assert.deepEqual(await (await fetch(`${s.base}/role`)).json(), { role: 'viewer' });
    const viewerSlides = await (await fetch(`${s.base}/slides.md`)).text();
    assert.doesNotMatch(viewerSlides, /Welcome everyone/);

    // Wrong token is rejected with 401
    const bad = await fetch(`${s.base}/?token=wrong`, { redirect: 'manual' });
    assert.equal(bad.status, 401);

    // Valid token sets HttpOnly cookie and redirects to clean /
    const login = await fetch(`${s.base}/?token=secret-token`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/');
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /^deck_token=secret-token; HttpOnly; SameSite=Lax; Path=\//);

    // Cookie authenticates /role and /slides.md (with notes)
    const cookieHeader = { cookie: cookie.split(';')[0] };
    assert.deepEqual(await (await fetch(`${s.base}/role`, { headers: cookieHeader })).json(), { role: 'presenter' });
    const presenterSlides = await (await fetch(`${s.base}/slides.md`, { headers: cookieHeader })).text();
    assert.match(presenterSlides, /Welcome everyone/);

    // Unauthenticated presenter POST is blocked with 401
    const unauth = await fetch(`${s.base}/pos`, { method: 'POST', body: JSON.stringify({ h: 1, v: 0 }) });
    assert.equal(unauth.status, 401);
  } finally {
    await s.close();
  }
});

test('fragment sync defaults missing f to -1 and SSE survives a broken client', async () => {
  const s = await start({ heartbeatMs: 40 });
  const viewer = await openSse(`${s.base}/events?role=viewer`);
  try {
    const initial = await viewer.waitFor(e => e.event === 'state');
    assert.equal(initial.data.pos.f, -1);

    // Heartbeat arrives on idle stream
    await viewer.waitFor(e => e.comment === ': ');

    // Inject a broken client ahead of real viewer to prove emit() isolates failures
    const broken = { res: { write() { throw new Error('broken pipe'); }, destroy() {} }, role: 'viewer' };
    s.clients.add(broken);

    const r = await fetch(`${s.base}/pos`, {
      method: 'POST',
      headers: { 'x-token': 'secret-token', 'content-type': 'application/json' },
      body: JSON.stringify({ h: 3, v: 0 }),
    });
    assert.equal(r.status, 204);
    assert.equal(s.clients.has(broken), false);

    const pos = await viewer.waitFor(e => e.event === 'pos');
    assert.deepEqual(pos.data, { h: 3, v: 0, f: -1 });
  } finally {
    viewer.close();
    await s.close();
  }
});

test('/question validates text, enforces slide cap, hides from viewers, and supports clear', async () => {
  const s = await start();
  const viewer = await openSse(`${s.base}/events?role=presenter`);   // no auth -> downgraded to viewer
  const presenter = await openSse(`${s.base}/events?role=presenter`, { 'x-token': 'secret-token' });
  try {
    await viewer.waitFor(e => e.event === 'state');
    await presenter.waitFor(e => e.event === 'state');

    // Blank question rejected
    const blank = await fetch(`${s.base}/question`, {
      method: 'POST',
      body: JSON.stringify({ key: '0.0', item: { p: [[10, 20]], text: '   ' } }),
    });
    assert.equal(blank.status, 400);

    // Fill per-slide cap (30) and verify 31st gets 429
    for (let i = 0; i < 30; i++) {
      const ok = await fetch(`${s.base}/question`, {
        method: 'POST',
        body: JSON.stringify({ key: '0.0', item: { p: [[10, 20]], text: `Q${i}` } }),
      });
      assert.equal(ok.status, 204);
    }
    const capped = await fetch(`${s.base}/question`, {
      method: 'POST',
      body: JSON.stringify({ key: '0.0', item: { p: [[10, 20]], text: 'overflow' } }),
    });
    assert.equal(capped.status, 429);

    await presenter.waitFor(e => e.event === 'question' && e.data.item.text === 'Q0');
    assert.equal(viewer.events.some(e => e.event === 'question'), false);

    // Clear questions
    const clr = await fetch(`${s.base}/edit`, {
      method: 'POST',
      headers: { 'x-token': 'secret-token' },
      body: JSON.stringify({ op: 'clear-questions' }),
    });
    assert.equal(clr.status, 204);
    await presenter.waitFor(e => e.event === 'clear-questions');
    assert.deepEqual(s.state.q, {});
  } finally {
    viewer.close();
    presenter.close();
    await s.close();
  }
});

test('export lock blocks concurrent requests and export errors return 500 (not 404)', async () => {
  let calls = 0;
  let release;
  const blocker = new Promise(r => { release = r; });
  const s = await start({
    exporter: async () => {
      calls++;
      await blocker;
      return Buffer.from('%PDF-test');
    },
  });
  try {
    const p1 = fetch(`${s.base}/export.pdf`, { headers: { 'x-token': 'secret-token' } });
    await new Promise(r => setTimeout(r, 20));
    const p2 = await fetch(`${s.base}/export.pdf`, { headers: { 'x-token': 'secret-token' } });
    assert.equal(p2.status, 429);
    release();
    const r1 = await p1;
    assert.equal(r1.status, 200);
    assert.equal(calls, 1);
  } finally {
    await s.close();
  }

  const failing = await start({
    exporter: async () => { throw Object.assign(new Error('spawn chromium ENOENT'), { code: 'ENOENT' }); },
  });
  try {
    const r = await fetch(`${failing.base}/export.pdf`, { headers: { 'x-token': 'secret-token' } });
    assert.equal(r.status, 500);
  } finally {
    await failing.close();
  }
});

test('split multibyte UTF-8 JSON decodes cleanly and >1MB payload returns 413', async () => {
  const s = await start();
  try {
    const payload = Buffer.from(JSON.stringify({ key: '1.0', item: { p: [[5, 5]], text: 'Café 🚀' } }), 'utf8');
    // Split right inside the 4-byte emoji sequence
    const emojiStart = payload.indexOf(Buffer.from('🚀'));
    const part1 = payload.subarray(0, emojiStart + 2);
    const part2 = payload.subarray(emojiStart + 2);

    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: s.port, path: '/question', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': payload.length },
      }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.write(part1);
      setTimeout(() => req.end(part2), 15);
    });
    assert.equal(status, 204);
    assert.equal(s.state.q['1.0'][0].text, 'Café 🚀');

    const huge = await fetch(`${s.base}/question`, { method: 'POST', body: 'x'.repeat(1_000_050) });
    assert.equal(huge.status, 413);
  } finally {
    await s.close();
  }
});

test('static files block traversal and serve SVG with image/svg+xml', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deck-test-'));
  await writeFile(join(dir, 'diagram.svg'), '<svg></svg>');
  const s = await start({ root: dir });
  try {
    const svg = await fetch(`${s.base}/diagram.svg`);
    assert.equal(svg.status, 200);
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');

    const trav = await fetch(`${s.base}/../server.mjs`);
    assert.notEqual(trav.status, 200);
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

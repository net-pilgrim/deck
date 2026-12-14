# Deck

A lightweight, live presentation server built on [Reveal.js](https://revealjs.com/), Server-Sent Events (SSE), and a [Rough.js](https://roughjs.com/) SVG drawing overlay.

One presenter drives slides, fragments, and live hand-drawn annotations while audience viewers follow along in real time and pin questions.

## Features

- **Live slide & fragment sync:** Viewers follow the presenter automatically over SSE (with periodic keep-alive heartbeats for reverse proxies).
- **Hand-drawn overlay:** Draw with pen, line, rectangle, and ellipse tools in a shared SVG coordinate space so strokes align across screen sizes.
- **Private speaker notes:** `Note:` blocks and `<aside class="notes">` are stripped from `/slides.md` for viewers and only shown to the authenticated presenter (in the side panel and Reveal's `S` speaker view).
- **Audience notes & questions:** Viewers can pin private notes (saved in `localStorage`) or send pinned questions directly to the presenter.
- **PDF & PowerPoint export:** Export slides with drawings to PDF (`Shift`-click for selectable-text vector PDF without drawings) or `.pptx` with speaker notes via headless Chromium.
- **Remote control:** Advance or rewind slides from any script or device with `POST /cmd`.
- **Zero-dependency core:** `server.mjs` uses only Node.js built-ins; export packages (`puppeteer-core`, `pptxgenjs`) are loaded lazily on demand.

## Quick start

### With Docker (recommended)

```bash
./run.sh            # builds image and starts on port 3000
./run.sh 8080       # custom port
DETACH=1 ./run.sh   # run in the background
```

`run.sh` prints the viewer URL, presenter URL (with a generated token if `PRESENTER_TOKEN` is unset), and remote-control `curl` command.

`public/` is bind-mounted read-only into the container, so you can edit `public/slides.md` and reload the browser without rebuilding.

Environment variables for `run.sh`:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Host port (can also be passed as the first argument) |
| `PRESENTER_TOKEN` | random 32-char hex | Presenter authentication token |
| `NAME` | `deck` | Docker container and image name |
| `DETACH` | `0` | Set to `1` to run container detached |

### With local Node.js (22+)

```bash
node server.mjs
```

The core server works with no `npm install`. To enable PDF/PPTX export locally, install dependencies and point `CHROMIUM` at a local Chromium/Chrome binary:

```bash
npm ci
CHROMIUM=/usr/bin/chromium node server.mjs
```

Environment variables for `server.mjs` / `export.mjs`:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `PRESENTER_TOKEN` | random 32-char hex | Presenter authentication token |
| `CHROMIUM` | `/usr/bin/chromium` | Path to Chromium binary for exports |
| `EXPORT_CHROMIUM_ARGS` | *(empty)* | Extra space-separated flags passed to Chromium |

## Authoring slides

Edit [`public/slides.md`](public/slides.md):

- Separate horizontal slides with `---` (with a blank line before it).
- Add presenter-only notes with `Note:` at the bottom of a slide.
- Use fenced code blocks with step highlights (e.g. ```` ```js [1|2-3] ````), Mermaid diagrams (```` ```mermaid ````), and KaTeX math (`$$ ... $$`).
- Place images or `.svg` diagrams in `public/` and reference them by filename.

## Using the app

- **Viewer (`/`):** Follows the presenter automatically. Use the bottom-right toolbar to pin a private note (📝), ask the presenter a question (❓), or toggle dark theme (🌙/☀️).
- **Presenter (`/?token=<TOKEN>`):** Visiting the tokenized URL sets an `HttpOnly` cookie and redirects to `/` so the secret does not stay in the address bar or SSE logs. Use the bottom-left toolbar to draw, change color, undo/clear strokes, export PDF/PPTX (matching the active light/dark theme), or toggle dark theme (🌙/☀️), and the top-right panel to read notes and manage/clear incoming questions. Press `S` for Reveal's speaker view.
- **Remote control:**

  ```bash
  curl -X POST -H 'x-token: <TOKEN>' \
    -H 'content-type: application/json' \
    -d '{"cmd":"next"}' \
    http://localhost:3000/cmd
  ```

  Valid commands are `"next"` and `"prev"`.

## HTTP API

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /?token=<TOKEN>` | Token | Validates token, sets `HttpOnly` `deck_token` cookie, redirects to `/` |
| `GET /role` | Optional | Returns `{"role":"presenter"\|"viewer"}` |
| `GET /events?role=...` | Optional | SSE stream (`state`, `pos`, `item`, `edit`, `question`, `clear-questions`, `cmd`) |
| `GET /slides.md` | Optional | Serves slides (notes stripped unless authenticated as presenter) |
| `POST /question` | Public | Submits a pinned question (`max 300 chars`, capped at 30/slide, 200 total) |
| `POST /pos` | Presenter | Updates current slide/fragment `{ h, v, f }` |
| `POST /item` | Presenter | Adds a drawing item to a slide |
| `POST /edit` | Presenter | `op`: `"undo"`, `"clear"` (per slide), or `"clear-questions"` |
| `POST /cmd` | Presenter | Sends `"next"` or `"prev"` to connected presenter |
| `GET /export.pdf` | Presenter | Exports PDF (`?vector=1` for text-only Reveal print layout) |
| `GET /export.pptx` | Presenter | Exports PowerPoint with slide images and speaker notes |

## Tests

```bash
npm test
# or via Docker:
docker run --rm -v "$PWD:/app" -w /app node:22-alpine npm test
```

## Deploying to Cloudflare Workers (`workers.dev`)

There are two ways to run Deck on `*.workers.dev`:

- **Workers Free tier (no Docker):** runs all live features (slide sync, drawing overlay, private speaker notes, audience questions, `POST /cmd`) using Workers Static Assets and a SQLite Durable Object. Server-side `/export.pdf` and `/export.pptx` are disabled (browser Print on `/?print-pdf` still works for text-only PDF).
- **Workers Paid + Containers:** runs [`Dockerfile`](Dockerfile) unmodified, including headless Chromium for `/export.pdf` and `/export.pptx`.

### Free tier (no server-side export)

**Prerequisites:** a free Cloudflare account and Wrangler (`npx wrangler login`). SQLite-backed Durable Objects and Static Assets are included on the Workers Free plan.

1. **Create `wrangler.jsonc`:**

   ```jsonc
   {
     "name": "deck",
     "main": "worker.mjs",
     "compatibility_date": "2026-12-14",
     "workers_dev": true,
     "assets": {
       "directory": "./public",
       "binding": "ASSETS",
       "run_worker_first": ["/", "/slides.md"]
     },
     "durable_objects": {
       "bindings": [
         {
           "name": "DECK",
           "class_name": "DeckRoom"
         }
       ]
     },
     "exports": {
       "DeckRoom": {
         "type": "durable-object",
         "storage": "sqlite"
       }
     }
   }
   ```

2. **Create `worker.mjs`:**

   ```js
   import { DurableObject } from 'cloudflare:workers';

   const KEY = /^\d{1,3}\.\d{1,3}$/;
   const MAX_BODY = 1e6, MAX_Q_TOTAL = 200, MAX_Q_SLIDE = 30;
   const enc = new TextEncoder();

   const sameToken = (a, b) => {
     if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
     const ba = enc.encode(a), bb = enc.encode(b);
     return ba.byteLength === bb.byteLength && crypto.subtle.timingSafeEqual(ba, bb);
   };

   const cookieToken = req => {
     for (const part of (req.headers.get('cookie') || '').split(';')) {
       const i = part.indexOf('=');
       if (i > 0 && part.slice(0, i).trim() === 'deck_token') {
         try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
       }
     }
     return '';
   };

   const isPresenter = (req, url, token) =>
     sameToken(req.headers.get('x-token'), token) ||
     sameToken(cookieToken(req), token) ||
     sameToken(url.searchParams.get('token'), token);

   const isFenceClose = (line, fence) => {
     const t = line.trim();
     return t.length >= fence.length && t.startsWith(fence[0].repeat(fence.length)) && t.replaceAll(fence[0], '') === '';
   };

   function stripNotes(md) {
     const out = [];
     let fence = '', inNotes = false;
     for (const line of md.split(/\r?\n/)) {
       if (fence) { out.push(line); if (isFenceClose(line, fence)) fence = ''; continue; }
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
     const stripHtml = s => s.replace(/<aside\b[^>]*\bclass\s*=\s*["']?[^"'>]*\bnotes\b[^"'>]*["']?[^>]*>[\s\S]*?<\/aside>/gi, '');
     let htmlFence = '', buf = '', res = '';
     for (const line of out) {
       if (htmlFence) { res += line + '\n'; if (isFenceClose(line, htmlFence)) htmlFence = ''; continue; }
       const fm = line.match(/^\s*(`{3,}|~{3,})/);
       if (fm) { res += stripHtml(buf); buf = ''; htmlFence = fm[1]; res += line + '\n'; }
       else buf += line + '\n';
     }
     return (res + stripHtml(buf)).replace(/\n$/, '');
   }

   async function readJson(req) {
     const text = await req.text();
     if (enc.encode(text).byteLength > MAX_BODY) throw Object.assign(new Error('too big'), { status: 413 });
     const v = text ? JSON.parse(text) : {};
     if (!v || typeof v !== 'object' || Array.isArray(v)) throw Object.assign(new Error('bad json'), { status: 400 });
     return v;
   }

   export class DeckRoom extends DurableObject {
     clients = new Set();
     heartbeat = null;
     state = { pos: { h: 0, v: 0, f: -1 }, strokes: {}, q: {} };

     send(c, msg) {
       try { c.controller.enqueue(enc.encode(msg)); }
       catch { this.drop(c); }
     }

     drop(c) {
       if (!c || !this.clients.delete(c)) return;
       try { c.controller.close(); } catch {}
       if (this.clients.size === 0 && this.heartbeat) {
         clearInterval(this.heartbeat);
         this.heartbeat = null;
       }
     }

     emit(ev, data, role) {
       const msg = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
       for (const c of [...this.clients]) if (!role || c.role === role) this.send(c, msg);
     }

     async fetch(request) {
       const url = new URL(request.url);
       const presenter = isPresenter(request, url, this.env.PRESENTER_TOKEN);

       if (url.pathname === '/events') {
         const role = url.searchParams.get('role') === 'presenter' && presenter ? 'presenter' : 'viewer';
         let client;
         const stream = new ReadableStream({
           start: controller => {
             client = { controller, role };
             this.clients.add(client);
             if (!this.heartbeat) {
               this.heartbeat = setInterval(() => {
                 for (const c of [...this.clients]) this.send(c, ': \n\n');
               }, 25000);
             }
             this.send(client, `event: state\ndata: ${JSON.stringify({ ...this.state, q: role === 'presenter' ? this.state.q : {} })}\n\n`);
           },
           cancel: () => this.drop(client),
         });
         request.signal.addEventListener('abort', () => this.drop(client), { once: true });
         return new Response(stream, {
           headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
         });
       }

       if (request.method === 'POST') {
         try {
           if (url.pathname === '/question') {
             const b = await readJson(request);
             const [x, y] = Array.isArray(b.item?.p?.[0]) ? b.item.p[0] : [];
             const text = typeof b.item?.text === 'string' ? b.item.text.trim().slice(0, 300) : '';
             if (!KEY.test(b.key) || !Number.isFinite(x) || !Number.isFinite(y) || !text) return new Response(null, { status: 400 });
             const total = Object.values(this.state.q).reduce((n, a) => n + a.length, 0);
             if (total >= MAX_Q_TOTAL || (this.state.q[b.key]?.length || 0) >= MAX_Q_SLIDE) return new Response('too many questions\n', { status: 429 });
             const item = { t: 'pin', k: 'question', p: [[x, y]], text };
             (this.state.q[b.key] ??= []).push(item);
             this.emit('question', { key: b.key, item }, 'presenter');
             return new Response(null, { status: 204 });
           }
           if (!presenter) return new Response(null, { status: 401 });
           const b = await readJson(request);
           if (url.pathname === '/cmd') {
             if (!['next', 'prev'].includes(b.cmd)) return new Response(null, { status: 400 });
             this.emit('cmd', { cmd: b.cmd }, 'presenter');
           } else if (url.pathname === '/pos') {
             this.state.pos = { h: +b.h || 0, v: +b.v || 0, f: Number.isInteger(b.f) ? b.f : -1 };
             this.emit('pos', this.state.pos, 'viewer');
           } else if (url.pathname === '/item' && KEY.test(b.key)) {
             (this.state.strokes[b.key] ??= []).push(b.item);
             this.emit('item', { key: b.key, item: b.item }, 'viewer');
           } else if (url.pathname === '/edit' && b.op === 'clear-questions') {
             this.state.q = {};
             this.emit('clear-questions', {}, 'presenter');
           } else if (url.pathname === '/edit' && KEY.test(b.key)) {
             if (b.op === 'undo') this.state.strokes[b.key]?.pop(); else this.state.strokes[b.key] = [];
             this.emit('edit', { key: b.key, op: b.op }, 'viewer');
           } else return new Response(null, { status: 404 });
           return new Response(null, { status: 204 });
         } catch (e) {
           return new Response(`${e.message}\n`, { status: e.status || 400 });
         }
       }

       return new Response(null, { status: 404 });
     }
   }

   export default {
     async fetch(request, env) {
       const url = new URL(request.url);
       const token = env.PRESENTER_TOKEN;
       const presenter = isPresenter(request, url, token);

       if (request.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
         if (!sameToken(url.searchParams.get('token'), token)) return new Response('invalid presenter token\n', { status: 401 });
         const secure = url.protocol === 'https:' ? '; Secure' : '';
         url.searchParams.delete('token');
         const qs = url.searchParams.toString();
         return new Response(null, {
           status: 302,
           headers: {
             'set-cookie': `deck_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/${secure}`,
             'cache-control': 'no-store',
             location: url.pathname + (qs ? `?${qs}` : ''),
           },
         });
       }
       if (url.pathname === '/role') {
         return Response.json({ role: presenter ? 'presenter' : 'viewer' }, { headers: { 'cache-control': 'no-store' } });
       }
       if (url.pathname === '/slides.md') {
         const asset = await env.ASSETS.fetch(new Request(new URL('/slides.md', url)));
         if (!asset.ok) return asset;
         const body = presenter ? await asset.text() : stripNotes(await asset.text());
         return new Response(body, { headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' } });
       }
       if (url.pathname === '/export.pdf' || url.pathname === '/export.pptx') {
         if (!presenter) return new Response(null, { status: 401 });
         return new Response('export requires headless Chromium; use browser Print on /?print-pdf or deploy with Containers\n', { status: 501 });
       }
       if (url.pathname === '/events' || request.method === 'POST') {
         return env.DECK.getByName('main').fetch(request);
       }
       return env.ASSETS.fetch(request);
     },
   };
   ```

3. **Deploy and set the presenter token:**

   ```bash
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put PRESENTER_TOKEN
   ```

   Open `https://deck.<your-subdomain>.workers.dev/?token=<PRESENTER_TOKEN>` as the presenter and `https://deck.<your-subdomain>.workers.dev/` for viewers. Re-run `npx wrangler deploy` after editing `public/slides.md`.

   To test locally, put `PRESENTER_TOKEN=<TOKEN>` in `.dev.vars` and run `npx wrangler dev`.

Notes for the Free tier:

- **Quotas:** Workers Free includes 100,000 Durable Object requests/day and 13,000 GB-s/day of DO duration (~28 hours/day for one active room). Static files in `public/` (other than `/` and `/slides.md`) are served directly without hitting the Worker or DO.
- **State resets:** Like the Node.js server, slide position, drawings, and questions live in the Durable Object's memory and reset when it is evicted after everyone disconnects.

### Full features with PDF/PPTX export (Workers Paid + Containers)

To run [`Dockerfile`](Dockerfile) unmodified (including headless Chromium exports), use [Cloudflare Containers](https://developers.cloudflare.com/containers/) routed to a single Durable Object instance.

**Prerequisites:** a Cloudflare account on the **Workers Paid** plan (Containers are not available on the Free tier), a running local Docker daemon, and Wrangler (`npx wrangler login`).

1. **Create `wrangler.jsonc`:**

   ```jsonc
   {
     "name": "deck",
     "main": "worker.mjs",
     "compatibility_date": "2026-12-14",
     "workers_dev": true,
     "containers": [
       {
         "class_name": "DeckContainer",
         "scheduling_policy": "durable_object",
         "images": {
           "base": {
             "dockerfile": "./Dockerfile"
           }
         }
       }
     ],
     "durable_objects": {
       "bindings": [
         {
           "name": "DECK",
           "class_name": "DeckContainer"
         }
       ]
     },
     "exports": {
       "DeckContainer": {
         "type": "durable-object",
         "storage": "sqlite"
       }
     }
   }
   ```

2. **Create `worker.mjs`:**

   ```js
   import { DurableObject } from 'cloudflare:workers';

   const PORT = 3000;
   const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;

   export class DeckContainer extends DurableObject {
     starting;
     monitoring;

     constructor(ctx, env) {
       super(ctx, env);
       if (ctx.container.running) {
         void ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
         this.observeExit();
       }
     }

     async fetch(request) {
       this.starting ??= this.startAndWait().finally(() => { this.starting = undefined; });
       await this.starting;

       const url = new URL(request.url);
       const isHttps = url.protocol === 'https:';
       url.protocol = 'http:';
       url.host = 'container';
       const forwarded = new Request(url, request);
       forwarded.headers.delete('host');
       if (isHttps) forwarded.headers.set('x-forwarded-proto', 'https');

       // Keep 302 from GET /?token=... so the browser receives Set-Cookie and strips ?token=.
       return this.ctx.container.getTcpPort(PORT).fetch(forwarded, { redirect: 'manual' });
     }

     async startAndWait() {
       const container = this.ctx.container;
       if (!container.running) {
         container.start({
           image: container.images.base,
           instance: 'basic',        // 1 GiB RAM; use 'standard-1' (4 GiB) for large Chromium exports, or 'lite' without exports
           enableInternet: true,     // needed so Chromium can load Reveal/Rough/Mermaid from cdn.jsdelivr.net during exports
           ...(this.env.PRESENTER_TOKEN ? { env: { PRESENTER_TOKEN: this.env.PRESENTER_TOKEN } } : {}),
         });
       }
       this.observeExit();
       await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

       const port = container.getTcpPort(PORT);
       for (let i = 0; i < 100; i++) {
         try {
           const res = await port.fetch('http://container/role', { signal: AbortSignal.timeout(1000) });
           await res.body?.cancel();
           if (res.ok) return;
         } catch {}
         await scheduler.wait(200);
       }
       throw new Error(`Container did not become ready on port ${PORT}`);
     }

     observeExit() {
       if (this.monitoring) return;
       this.monitoring = this.ctx.container.monitor()
         .catch(err => console.error('Container failed:', err))
         .finally(() => { this.monitoring = undefined; });
       this.ctx.waitUntil(this.monitoring);
     }
   }

   export default {
     fetch(request, env) {
       // Route every request to one named instance so all viewers share the presenter's state.
       return env.DECK.getByName('main').fetch(request);
     },
   };
   ```

3. **Deploy and set the presenter token:**

   ```bash
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put PRESENTER_TOKEN
   ```

   Wrangler builds [`Dockerfile`](Dockerfile) for `linux/amd64` via your local Docker daemon, pushes it to Cloudflare, and publishes to `https://deck.<your-subdomain>.workers.dev/`. Open `/?token=<PRESENTER_TOKEN>` as the presenter and `/` for viewers.

   To test locally with Wrangler before deploying, put `PRESENTER_TOKEN=<TOKEN>` in `.dev.vars` and run `npx wrangler dev`.

Notes for Containers:

- **Updating slides:** `public/` is baked into the image at build time, so re-run `npx wrangler deploy` after editing `public/slides.md`.
- **Scaling to zero:** Deck's 25 s SSE heartbeats keep active streams alive through Cloudflare's ~100 s idle proxy timeout; once idle past `INACTIVITY_TIMEOUT_MS`, the container sleeps and in-memory state (slide position, drawings, questions) resets. Setting `PRESENTER_TOKEN` as a Worker secret keeps the presenter URL stable across restarts.
- **Instance sizing:** `basic` (1 GiB RAM) handles presenting and light PDF/PPTX exports. Bump `instance` to `'standard-1'` (4 GiB) if large decks run out of memory during Chromium exports, or lower to `'lite'` (256 MiB) and remove `enableInternet: true` if you don't need exports.

## Notes for production

- **Serve over HTTPS:** Place the server behind a TLS reverse proxy (Caddy, nginx, Traefik) when running on a shared network.
- **In-memory state:** Slide position, drawings, and audience questions live in memory and reset when the server restarts.
- **External assets:** Reveal.js, Rough.js, and (when used) Mermaid are loaded from `cdn.jsdelivr.net`, so browsers (and the container during exports) need internet access unless those assets are vendored into `public/`.

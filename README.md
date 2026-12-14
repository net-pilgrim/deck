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

## Notes for production

- **Serve over HTTPS:** Place the server behind a TLS reverse proxy (Caddy, nginx, Traefik) when running on a shared network.
- **In-memory state:** Slide position, drawings, and audience questions live in memory and reset when the server restarts.
- **External assets:** Reveal.js, Rough.js, and (when used) Mermaid are loaded from `cdn.jsdelivr.net`, so browsers (and the container during exports) need internet access unless those assets are vendored into `public/`.

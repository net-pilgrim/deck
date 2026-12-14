// Export via headless Chromium: renders every slide (drawings included) to PNG, then packs PDF or PPTX.
// Loaded lazily by server.mjs, so the server still runs without these dependencies.
import puppeteer from 'puppeteer-core';
import PptxGenJS from 'pptxgenjs';

const W = 960, H = 700, SCALE = 2;           // must match Reveal's width/height in index.html
const PX = 96;                                // CSS px per inch, for PPTX layout
const settle = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150)))));

export async function exportDeck(kind, { port, token, strokes, vector = false, theme = 'light' }) {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
    headless: true,
    // --no-sandbox: the container drops all capabilities, so Chromium's own sandbox cannot start.
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', ...(process.env.EXPORT_CHROMIUM_ARGS?.split(' ').filter(Boolean) ?? [])],
  });
  try {
    if (token) {
      await browser.setCookie({
        name: 'deck_token',
        value: encodeURIComponent(token),
        domain: '127.0.0.1',
        path: '/',
        httpOnly: true,
      });
    }
    const page = await browser.newPage();
    await page.setViewport({ width: W, height: H, deviceScaleFactor: SCALE });
    const tq = theme === 'dark' ? '&theme=dark' : '';
    const open = async q => {
      await page.goto(`http://127.0.0.1:${port}/?export${tq}${q}`, { waitUntil: 'networkidle0', timeout: 45000 });
      await page.waitForFunction('window.Reveal?.isReady() && window.deckOverlay', { timeout: 20000 });
      await page.evaluate(() => document.fonts.ready);
    };

    if (kind === 'pdf' && vector) {            // reveal's own print layout: selectable text, no drawings
      await open('&print-pdf');
      await page.addStyleTag({ content: 'deck-overlay{display:none!important}' });   // empty fixed layer would repeat on every page
      return Buffer.from(await page.pdf({ preferCSSPageSize: true, printBackground: true }));
    }

    await open('');
    await page.addStyleTag({ content: '.reveal .fragment{opacity:1!important;visibility:visible!important}' });   // flatten fragments
    const slides = await page.evaluate(() => Reveal.getSlides().filter(s => !s.classList.contains('stack')).map(s => { const { h, v } = Reveal.getIndices(s); return { h, v }; }));

    const shots = [];
    for (const { h, v } of slides) {
      const notes = await page.evaluate((h, v, all) => {
        Reveal.slide(h, v);
        // Key from getIndices() with no argument: getIndices(slide) leaves v undefined on horizontal-only slides.
        const i = Reveal.getIndices();
        window.deckOverlay.show(all[`${i.h}.${i.v}`] || []);
        const d = document.createElement('div');
        d.innerHTML = (Reveal.getSlideNotes(Reveal.getCurrentSlide()) || '').replace(/<br\s*\/?>|<\/p>|<\/li>/gi, '\n');
        return d.textContent.trim();
      }, h, v, strokes);
      await settle(page);
      shots.push({ png: (await page.screenshot({ type: 'png' })).toString('base64'), notes });
    }

    if (kind === 'pptx') {
      const pptx = new PptxGenJS();
      pptx.defineLayout({ name: 'DECK', width: W / PX, height: H / PX });
      pptx.layout = 'DECK';
      for (const { png, notes } of shots) {
        const s = pptx.addSlide();
        s.addImage({ data: `image/png;base64,${png}`, x: 0, y: 0, w: W / PX, h: H / PX });
        if (notes) s.addNotes(notes);
      }
      return Buffer.from(await pptx.write({ outputType: 'nodebuffer' }));
    }

    const doc = await browser.newPage();       // image-per-page PDF
    await doc.setContent(`<style>@page{size:${W}px ${H}px;margin:0}html,body{margin:0}
      img{display:block;width:${W}px;height:${H}px;page-break-after:always}img:last-child{page-break-after:auto}</style>` +
      shots.map(s => `<img src="data:image/png;base64,${s.png}">`).join(''));
    return Buffer.from(await doc.pdf({ preferCSSPageSize: true, printBackground: true }));
  } finally {
    await browser.close();
  }
}

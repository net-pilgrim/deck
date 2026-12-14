# Training 101

Press nothing. The presenter drives.

Note: Welcome everyone. Check that the audio works.

---

## Why bother

- Hand-drawn overlay
- Shared view box

Note: Draw an arrow at "Shared view box" and ask who has seen this fail.

---

## Questions?

Pin one on this slide.

---

## Code and math

```js [1|2-3]
const next = () => post('/cmd', { cmd: 'next' });
const key = ({ h, v }) => `${h}.${v}`;
console.log(key({ h: 1, v: 0 }));
```

$$ e^{i\pi} + 1 = 0 $$

---

## Architecture

```mermaid
flowchart LR
  P[Presenter] -->|POST pos/item/edit| S[server.mjs]
  S -->|SSE events| V[Viewers]
  V -->|POST question| S
  S -->|SSE question| P
```

import { getBounds } from '@boardcollab/shared';

// Bounds are cached per element *object*. Immer gives an element a new
// identity only when it changes, so the cache is always correct and culling
// a 10k-element board costs ~10k WeakMap lookups.
const boundsCache = new WeakMap();
export function cachedBounds(el) {
  let b = boundsCache.get(el);
  if (!b) {
    b = getBounds(el);
    boundsCache.set(el, b);
  }
  return b;
}

/** Visible board rectangle for a stage transform, with an overscan margin. */
export function viewportRect({ x, y, scale }, width, height, overscan = 0.25) {
  const w = width / scale;
  const h = height / scale;
  const left = -x / scale;
  const top = -y / scale;
  return { minX: left - w * overscan, minY: top - h * overscan, maxX: left + w * (1 + overscan), maxY: top + h * (1 + overscan) };
}

/**
 * Viewport virtualisation: ids (z-ordered) whose bounds intersect the view.
 * Elements in `always` (selected / being dragged) are always kept.
 */
export function cullVisible(order, byId, rect, always) {
  const out = [];
  for (const id of order) {
    const el = byId[id];
    if (!el) continue;
    const b = cachedBounds(el);
    if ((b.maxX >= rect.minX && b.minX <= rect.maxX && b.maxY >= rect.minY && b.minY <= rect.maxY) || always?.has(id)) {
      out.push(id);
    }
  }
  return out;
}

/** Ramer–Douglas–Peucker on a flat [x0,y0,x1,y1,...] array. */
export function simplifyPoints(points, epsilon = 0.75) {
  const n = points.length / 2;
  if (n <= 2) return points.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = points[a * 2];
    const ay = points[a * 2 + 1];
    const bx = points[b * 2];
    const by = points[b * 2 + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy) || 1;
    let maxD = 0;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = points[i * 2];
      const py = points[i * 2 + 1];
      const d = Math.abs(dy * px - dx * py + bx * ay - by * ax) / len;
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > epsilon && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i * 2], points[i * 2 + 1]);
  return out;
}

/** Normalise a drag rectangle so width/height are positive. */
export function normalizeRect(x0, y0, x1, y1) {
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
}

export const round2 = (v) => Math.round(v * 100) / 100;

export function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  let pendingArgs = null;
  const run = () => {
    clearTimeout(timer);
    timer = null;
    const a = pendingArgs;
    pendingArgs = null;
    if (!a) return;
    last = Date.now();
    fn(...a);
  };
  const t = (...args) => {
    pendingArgs = args;
    const wait = ms - (Date.now() - last);
    if (wait <= 0) run();
    else if (!timer) timer = setTimeout(run, wait);
  };
  t.flush = () => {
    if (timer) {
      clearTimeout(timer);
      run();
    }
  };
  t.cancel = () => {
    clearTimeout(timer);
    timer = null;
    pendingArgs = null;
  };
  return t;
}

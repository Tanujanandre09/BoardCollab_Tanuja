import { validateElement, validateProp, getBounds, boundsOfAll, sortByZ, renderSvg, drawToContext, exportFrame } from '../src/index.js';

const els = [
  { id: 's', type: 'stroke', x: 10, y: 10, points: [0, 0, 20, 30], strokeWidth: 4, z: 3 },
  { id: 'r', type: 'rect', x: 0, y: 0, width: 50, height: -20, fill: '#ff0000', z: 1, rotation: 45 },
  { id: 'e', type: 'ellipse', x: 100, y: 0, width: 40, height: 20, z: 2 },
  { id: 't', type: 'text', x: 0, y: 100, text: 'a<b>\nline two', fontSize: 10, z: 4, fill: '#00ff00' },
  { id: 'dot', type: 'stroke', x: 5, y: 5, points: [1, 1], z: 5 },
];

describe('element validation', () => {
  test('valid elements pass', () => {
    for (const el of els) expect(validateElement(el)).toBeNull();
  });
  test.each([
    [null, /object/],
    [{ id: 'bad id', type: 'rect', x: 0, y: 0 }, /id/],
    [{ id: 'a', type: 'svg', x: 0, y: 0 }, /type/],
    [{ id: 'a', type: 'rect', x: 0, y: 0, createdBy: 5 }, /createdBy/],
    [{ id: 'a', type: 'rect', x: 0, y: 0, createdAt: 'now' }, /createdAt/],
    [{ id: 'a', type: 'rect', x: 0, y: 0, style: 'x' }, /unknown/],
    [{ id: 'a', type: 'rect', x: 0 }, /required/],
    [{ id: 'a', type: 'stroke', x: 0, y: 0 }, /points/],
    [{ id: 'a', type: 'text', x: 0, y: 0 }, /text/],
    [{ id: 'a', type: 'rect', x: 0, y: 0, opacity: 3 }, /opacity/],
  ])('rejects %j', (el, re) => {
    expect(validateElement(el)).toMatch(re);
  });
  test('validateProp', () => {
    expect(validateProp('x', 5)).toBeNull();
    expect(validateProp('evil', 5)).toMatch(/cannot/);
    expect(validateProp('fill', 'url(javascript:1)')).toMatch(/invalid/);
  });
});

describe('bounds', () => {
  test('stroke, text, rotated rect, empty stroke', () => {
    expect(getBounds(els[0])).toEqual({ minX: 8, minY: 8, maxX: 32, maxY: 42 });
    const t = getBounds(els[3]);
    expect(t.maxY - t.minY).toBeCloseTo(24);
    const r = getBounds(els[1]);
    expect(r.maxX - r.minX).toBeCloseTo(70 / Math.SQRT2, 1); // rotated AABB
    expect(getBounds({ id: 'x', type: 'stroke', x: 1, y: 1, points: [] })).toEqual({ minX: 1, minY: 1, maxX: 1, maxY: 1 });
    expect(boundsOfAll([])).toBeNull();
    expect(boundsOfAll(els).maxX).toBeGreaterThanOrEqual(140);
    expect([...els].sort(sortByZ).map((e) => e.id)).toEqual(['r', 'e', 's', 't', 'dot']);
    expect(sortByZ({ id: 'a' }, { id: 'b' })).toBe(-1);
  });
});

describe('exporters', () => {
  test('SVG contains every element, escaped text, background', () => {
    const svg = renderSvg(els, { background: '#123456' });
    expect(svg).toMatch(/^<\?xml/);
    expect(svg).toContain('fill="#123456"');
    expect(svg).toContain('<path d="M0 0 L20 30"');
    expect(svg).toContain('rotate(45)');
    expect(svg).toContain('<ellipse');
    expect(svg).toContain('a&lt;b&gt;');
    expect(svg).toContain('line two');
    expect(renderSvg([])).toContain('viewBox');
    expect(renderSvg([{ id: 'q', type: 'unknown', x: 0, y: 0 }])).toContain('<svg');
  });

  test('drawToContext issues canvas calls for each type', () => {
    const calls = [];
    const props = {};
    const ctx = new Proxy(
      {},
      {
        get: (_t, k) => (k in props ? props[k] : typeof k === 'string' ? (...a) => calls.push([k, ...a]) : undefined),
        set: (_t, k, v) => {
          props[k] = v;
          calls.push([`set:${String(k)}`, v]);
          return true;
        },
      }
    );
    const frame = drawToContext(ctx, els, { scale: 2 });
    expect(frame).toEqual(exportFrame(els));
    const names = calls.map((c) => c[0]);
    expect(names).toEqual(expect.arrayContaining(['scale', 'fillRect', 'strokeRect', 'ellipse', 'fillText', 'lineTo', 'rotate']));
    expect(calls.filter((c) => c[0] === 'fillText')).toHaveLength(2);
  });
});

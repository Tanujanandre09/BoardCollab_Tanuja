import {
  ops,
  applyOp,
  transform,
  transformAgainst,
  validateOp,
  buildUndoEntry,
  undoEntryToOp,
  touchedIds,
} from '../src/ot.js';

const rect = (id, extra = {}) => ({ id, type: 'rect', x: 0, y: 0, width: 10, height: 10, z: 1, ...extra });

describe('applyOp', () => {
  test('add, update, delete', () => {
    const doc = {};
    applyOp(doc, ops.add(rect('a')));
    expect(doc.a.x).toBe(0);
    applyOp(doc, ops.update('a', { x: 5, fill: '#ff0000' }));
    expect(doc.a).toMatchObject({ x: 5, fill: '#ff0000' });
    applyOp(doc, ops.remove('a'));
    expect(doc.a).toBeUndefined();
  });

  test('update of a missing element is ignored', () => {
    const doc = {};
    applyOp(doc, ops.update('ghost', { x: 1 }));
    expect(doc).toEqual({});
  });

  test('applied values are copies, not references', () => {
    const el = rect('a', { points: undefined });
    const op = ops.add(el);
    const doc = {};
    applyOp(doc, op);
    op[0].oi.x = 999;
    expect(doc.a.x).toBe(0);
  });
});

describe('transform semantics (the conflict rules)', () => {
  test('same property: the op sequenced later wins on both sides (TP1)', () => {
    const base = { a: rect('a') };
    const A = ops.update('a', { x: 100, y: 100 });
    const B = ops.update('a', { x: 200, y: 200 });
    // server receives A first, then B (B transformed 'left' = B wins)
    const serverDoc = applyOp(applyOp(structuredClone(base), A), transform(B, A, 'left'));
    // client A had A locally, receives B' = transform(B, A, 'left')
    const clientA = applyOp(applyOp(structuredClone(base), A), transform(B, A, 'left'));
    // client B had B pending, receives A transformed 'right' against B
    const clientB = applyOp(applyOp(structuredClone(base), B), transform(A, B, 'right'));
    expect(serverDoc.a).toMatchObject({ x: 200, y: 200 });
    expect(clientA).toEqual(serverDoc);
    expect(clientB).toEqual(serverDoc);
  });

  test('different properties of one element both survive', () => {
    const base = { a: rect('a') };
    const A = ops.update('a', { x: 50 });
    const B = ops.update('a', { fill: '#00ff00' });
    const doc = applyOp(applyOp(structuredClone(base), A), transform(B, A, 'left'));
    expect(doc.a).toMatchObject({ x: 50, fill: '#00ff00' });
  });

  test('an edit concurrent with a delete is dropped', () => {
    expect(transform(ops.update('a', { x: 1 }), ops.remove('a'), 'left')).toEqual([]);
  });

  test('clear does not remove concurrently added elements', () => {
    const base = { a: rect('a'), b: rect('b') };
    const clear = ops.removeMany(['a', 'b']);
    const add = ops.add(rect('c'));
    const doc = applyOp(applyOp(structuredClone(base), add), transform(clear, add, 'left'));
    expect(Object.keys(doc)).toEqual(['c']);
  });

  test('transformAgainst rebases across several ops', () => {
    const op = ops.update('a', { x: 1, y: 1 });
    const out = transformAgainst(op, [ops.update('a', { x: 5 }), ops.update('b', { y: 3 })], 'right');
    expect(out).toEqual([{ p: ['elements', 'a', 'y'], od: null, oi: 1 }]);
  });
});

describe('validateOp', () => {
  test('accepts well-formed ops', () => {
    expect(validateOp(ops.add(rect('a')))).toBeNull();
    expect(validateOp(ops.update('a', { x: 4, stroke: '#123' }))).toBeNull();
    expect(validateOp(ops.remove('a'))).toBeNull();
  });
  test.each([
    ['not array', {}],
    ['empty', []],
    ['bad root', [{ p: ['users', 'a'], oi: {} }]],
    ['bad id', [{ p: ['elements', 'a b'], od: {} }]],
    ['unknown prop', [{ p: ['elements', 'a', 'onclick'], oi: 'x' }]],
    ['bad color', [{ p: ['elements', 'a', 'fill'], oi: 'red;evil' }]],
    ['NaN coord', [{ p: ['elements', 'a', 'x'], oi: Number.NaN }]],
    ['prop delete', [{ p: ['elements', 'a', 'x'], od: 1 }]],
    ['id mismatch', [{ p: ['elements', 'a'], oi: rect('b') }]],
    ['bad type', [{ p: ['elements', 'a'], oi: { ...rect('a'), type: 'script' } }]],
    ['extra field', [{ p: ['elements', 'a'], od: {}, li: 1 }]],
    ['deep path', [{ p: ['elements', 'a', 'points', 0], oi: 1 }]],
    ['too many points', ops.add({ id: 'a', type: 'stroke', x: 0, y: 0, points: new Array(5000).fill(1) })],
  ])('rejects %s', (_name, op) => {
    expect(validateOp(op)).toEqual(expect.any(String));
  });
});

describe('selective per-user undo', () => {
  test('undo restores own property change', () => {
    const pre = { a: rect('a') };
    const op = ops.update('a', { x: 40 });
    const post = applyOp(structuredClone(pre), op);
    const entry = buildUndoEntry(op, pre, post);
    const { op: undo } = undoEntryToOp(entry, post);
    expect(applyOp(structuredClone(post), undo).a.x).toBe(0);
  });

  test("undo never overwrites another user's newer edit", () => {
    const pre = { a: rect('a') };
    const mine = ops.update('a', { x: 40, fill: '#111111' });
    const post = applyOp(structuredClone(pre), mine);
    const entry = buildUndoEntry(mine, pre, post);
    const theirs = applyOp(structuredClone(post), ops.update('a', { x: 99 }));
    const { op, skipped } = undoEntryToOp(entry, theirs);
    expect(skipped).toBe(1);
    const after = applyOp(structuredClone(theirs), op);
    expect(after.a.x).toBe(99); // their move survives
    expect(after.a.fill).toBeUndefined(); // my recolour is undone
  });

  test('undo of add removes, undo of delete restores, skipped when already gone', () => {
    const add = ops.add(rect('n'));
    const entryAdd = buildUndoEntry(add, {}, applyOp({}, add));
    expect(undoEntryToOp(entryAdd, { n: rect('n') }).op).toEqual(ops.remove('n'));
    expect(undoEntryToOp(entryAdd, {}).skipped).toBe(1);

    const pre = { d: rect('d', { fill: '#abcdef' }) };
    const del = ops.remove('d');
    const entryDel = buildUndoEntry(del, pre, {});
    const { op } = undoEntryToOp(entryDel, {});
    expect(applyOp({}, op).d.fill).toBe('#abcdef');
  });

  test('no-op changes produce no entry', () => {
    const pre = { a: rect('a') };
    expect(buildUndoEntry(ops.update('a', { x: 0 }), pre, structuredClone(pre))).toBeNull();
  });

  test('touchedIds de-duplicates', () => {
    expect(touchedIds([...ops.update('a', { x: 1, y: 2 }), ...ops.remove('b')])).toEqual(['a', 'b']);
  });
});

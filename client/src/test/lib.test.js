import { renderHook, act } from '@testing-library/react';
import { cullVisible, viewportRect, simplifyPoints, normalizeRect, throttle, cachedBounds } from '../lib/geometry.js';
import { createPreviewStore, usePreview } from '../lib/previewStore.js';
import { exportSvg, exportPng } from '../lib/exporters.js';
import { saveRoomState, loadRoomState, clearRoomState } from '../lib/offlineStore.js';
import { api, ApiError } from '../lib/api.js';

vi.mock('idb-keyval', () => ({
  get: vi.fn(() => Promise.reject(new Error('no idb'))),
  set: vi.fn(() => Promise.reject(new Error('no idb'))),
  del: vi.fn(() => Promise.resolve()),
}));

describe('viewport virtualisation', () => {
  test('only elements intersecting the viewport (plus overscan) are kept', () => {
    const byId = {};
    const order = [];
    for (let i = 0; i < 10000; i++) {
      const id = `e${i}`;
      byId[id] = { id, type: 'rect', x: (i % 100) * 100, y: Math.floor(i / 100) * 100, width: 50, height: 50 };
      order.push(id);
    }
    const rect = viewportRect({ x: 0, y: 0, scale: 1 }, 1000, 500, 0);
    const visible = cullVisible(order, byId, rect, new Set(['e9999']));
    expect(visible.length).toBeLessThan(100);
    expect(visible).toContain('e0');
    expect(visible).toContain('e9999'); // selected stays mounted
    expect(cachedBounds(byId.e0)).toBe(cachedBounds(byId.e0));
  });

  test('viewportRect follows pan and zoom', () => {
    expect(viewportRect({ x: -100, y: -50, scale: 2 }, 200, 100, 0)).toEqual({ minX: 50, minY: 25, maxX: 150, maxY: 75 });
  });
});

describe('geometry helpers', () => {
  test('RDP simplification drops collinear points', () => {
    const line = [];
    for (let i = 0; i <= 50; i++) line.push(i, i);
    expect(simplifyPoints(line, 0.5)).toEqual([0, 0, 50, 50]);
    expect(simplifyPoints([0, 0, 10, 0, 10, 10], 0.5)).toEqual([0, 0, 10, 0, 10, 10]);
    expect(simplifyPoints([1, 2], 1)).toEqual([1, 2]);
  });
  test('normalizeRect', () => {
    expect(normalizeRect(10, 10, 0, 5)).toEqual({ x: 0, y: 5, width: 10, height: 5 });
  });
  test('throttle runs leading + trailing and supports flush/cancel', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const t = throttle(fn, 100);
    t(1);
    t(2);
    t(3);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenLastCalledWith(3);
    t(4);
    t(5);
    t.flush();
    expect(fn).toHaveBeenLastCalledWith(5);
    t(6);
    t(7);
    t.cancel();
    vi.advanceTimersByTime(200);
    expect(fn).not.toHaveBeenCalledWith(7);
    vi.useRealTimers();
  });
});

describe('preview store', () => {
  test('cursors, appended strokes, drags, end, leave, settle and prune', () => {
    const s = createPreviewStore({ staleMs: 1000 });
    const seen = vi.fn();
    s.subscribe(seen);
    s.applyBatch(
      [
        { kind: 'cursor', userId: 'u2', x: 1, y: 2, name: 'Bo', color: '#f00' },
        { kind: 'cursor', userId: 'me', x: 9, y: 9 },
        { kind: 'stroke', userId: 'u2', id: 's1', points: [0, 0], stroke: '#000', strokeWidth: 2 },
        { kind: 'stroke', userId: 'u2', id: 's1', points: [5, 5], append: true },
        { kind: 'drag', userId: 'u2', id: 'r1', x: 10, y: 20 },
      ],
      'me'
    );
    const st = s.getState();
    expect(st.cursors.get('u2')).toMatchObject({ x: 1, y: 2, name: 'Bo' });
    expect(st.cursors.has('me')).toBe(false);
    expect(st.strokes.get('s1').points).toEqual([0, 0, 5, 5]);
    expect(st.drags.get('r1')).toMatchObject({ x: 10, y: 20 });
    s.applyBatch([{ kind: 'end', userId: 'u2', id: 's1' }, { kind: 'leave', userId: 'u2' }], 'me');
    expect(s.getState().strokes.size).toBe(0);
    expect(s.getState().cursors.size).toBe(0);
    s.settle(['r1']);
    expect(s.getState().drags.size).toBe(0);
    s.applyBatch([{ kind: 'cursor', userId: 'u3', x: 0, y: 0 }], 'me');
    s.prune(Date.now() + 5000);
    expect(s.getState().cursors.size).toBe(0);
    s.clear();
    expect(seen).toHaveBeenCalled();
  });

  test('usePreview subscribes to a slice', () => {
    const s = createPreviewStore();
    const { result } = renderHook(() => usePreview(s, (st) => st.drags.get('x')));
    expect(result.current).toBeUndefined();
    act(() => s.applyBatch([{ kind: 'drag', userId: 'o', id: 'x', x: 3 }], 'me'));
    expect(result.current).toMatchObject({ x: 3 });
    const { result: none } = renderHook(() => usePreview(null, () => 1));
    expect(none.current).toBeUndefined();
  });
});

describe('exporters', () => {
  const els = { a: { id: 'a', type: 'rect', x: 0, y: 0, width: 10, height: 10, z: 1 } };
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
  });
  test('SVG download', () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const svg = exportSvg(els, 'My board!');
    expect(svg).toContain('<rect');
    expect(click).toHaveBeenCalled();
  });
  test('PNG fails cleanly without a canvas backend', () => {
    expect(() => exportPng(els, 'b')).toThrow(/Canvas/);
  });
});

describe('offline store', () => {
  test('falls back to localStorage when IndexedDB is unavailable', async () => {
    await saveRoomState('r1', { rev: 3, pending: [] });
    expect(await loadRoomState('r1')).toEqual({ rev: 3, pending: [] });
    await clearRoomState('r1');
    expect(await loadRoomState('r1')).toBeNull();
  });
});

describe('api client', () => {
  test('returns JSON, handles 204 and surfaces errors', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1 }) })
      .mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ details: ['bad name'] }) });
    expect(await api('/x', { token: 't', body: { a: 1 }, method: 'POST' })).toEqual({ ok: 1 });
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer t');
    expect(await api('/y')).toBeNull();
    await expect(api('/z')).rejects.toEqual(new ApiError(400, 'bad name'));
  });
});

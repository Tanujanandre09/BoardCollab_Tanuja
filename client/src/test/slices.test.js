import { ops } from '@boardcollab/shared';
import canvas, { resetElements, applyOps, clearLocal, selectMaxZ, selectElementCount } from '../store/canvasSlice.js';
import ui, { setTool, setStrokeWidth, setFontSize, pushToast, dismissToast, select, resetBoardUi, setConnection } from '../store/uiSlice.js';
import auth, { sessionExpired, login, logout } from '../store/authSlice.js';

const rect = (id, z) => ({ id, type: 'rect', x: 0, y: 0, width: 1, height: 1, z });

describe('canvas slice', () => {
  test('reset sorts by z', () => {
    const s = canvas(undefined, resetElements({ b: rect('b', 2), a: rect('a', 1), c: rect('c', 3) }));
    expect(s.order).toEqual(['a', 'b', 'c']);
  });

  test('applyOps keeps order incrementally and preserves untouched identities', () => {
    let s = canvas(undefined, resetElements({ a: rect('a', 1), c: rect('c', 3) }));
    const aBefore = s.byId.a;
    s = canvas(s, applyOps(ops.add(rect('b', 2))));
    expect(s.order).toEqual(['a', 'b', 'c']);
    expect(s.byId.a).toBe(aBefore); // structural sharing => memoised shapes skip render
    s = canvas(s, applyOps(ops.update('a', { z: 10 })));
    expect(s.order).toEqual(['b', 'c', 'a']);
    s = canvas(s, applyOps(ops.update('b', { x: 5 })));
    expect(s.order).toEqual(['b', 'c', 'a']);
    s = canvas(s, applyOps(ops.remove('c')));
    expect(s.order).toEqual(['b', 'a']);
    expect(selectElementCount({ canvas: s })).toBe(2);
    expect(selectMaxZ({ canvas: s })).toBe(10);
    expect(selectMaxZ({ canvas: canvas(s, clearLocal()) })).toBe(0);
  });
});

describe('ui slice', () => {
  test('tools, clamping, toasts', () => {
    let s = ui(undefined, select('x'));
    s = ui(s, setTool('rect'));
    expect(s).toMatchObject({ tool: 'rect', selectedId: null });
    s = ui(s, setTool('nope'));
    expect(s.tool).toBe('rect');
    expect(ui(s, setStrokeWidth(999)).strokeWidth).toBe(50);
    expect(ui(s, setFontSize('abc')).fontSize).toBe(24);
    for (let i = 0; i < 6; i++) s = ui(s, pushToast(`t${i}`));
    expect(s.toasts).toHaveLength(4);
    s = ui(s, dismissToast(s.toasts[0].id));
    expect(s.toasts).toHaveLength(3);
    s = ui(s, setConnection({ status: 'online', latency: 5 }));
    s = ui(s, resetBoardUi());
    expect(s.connection.status).toBe('connecting');
  });
});

describe('auth slice', () => {
  test('login stores the session; expiry and logout clear it', () => {
    let s = auth(undefined, { type: login.fulfilled.type, payload: { token: 'tok', user: { id: '1', name: 'A' } } });
    expect(s.token).toBe('tok');
    expect(JSON.parse(localStorage.getItem('boardcollab.auth')).token).toBe('tok');
    s = auth(s, sessionExpired());
    expect(s.token).toBeNull();
    expect(s.error).toMatch(/expired/);
    s = auth(s, { type: login.rejected.type, error: { message: 'bad creds' } });
    expect(s.error).toBe('bad creds');
    s = auth({ ...s, token: 'x' }, { type: logout.fulfilled.type });
    expect(localStorage.getItem('boardcollab.auth')).toBeNull();
  });
});

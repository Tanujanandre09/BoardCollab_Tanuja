import { screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ops } from '@boardcollab/shared';
import Toolbar from '../components/Toolbar.jsx';
import UserList, { initials } from '../components/UserList.jsx';
import StatusBar, { Toasts } from '../components/StatusBar.jsx';
import CanvasBoard from '../components/CanvasBoard.jsx';
import AuthPage from '../pages/AuthPage.jsx';
import RoomsPage from '../pages/RoomsPage.jsx';
import BoardPage from '../pages/BoardPage.jsx';
import { AppRoutes } from '../App.jsx';
import { resetElements } from '../store/canvasSlice.js';
import { pushToast, setConnection, setUsers, setMe, select } from '../store/uiSlice.js';
import { createPreviewStore } from '../lib/previewStore.js';
import { pointer } from './konvaMock.jsx';
import { renderWithStore, authed } from './utils.jsx';
import { render } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { makeStore } from '../store/index.js';

const fakeSession = () => ({
  previews: createPreviewStore(),
  submit: vi.fn(),
  undo: vi.fn(),
  redo: vi.fn(),
  cursor: vi.fn(),
  drag: vi.fn(),
  strokePreview: vi.fn(),
  endPreview: vi.fn(),
  dispose: vi.fn(),
});

describe('Toolbar', () => {
  test('selects tools/colours and guards Clear with a confirmation', async () => {
    const onClear = vi.fn();
    const onExport = vi.fn();
    const onUndo = vi.fn();
    const { store } = renderWithStore(<Toolbar onUndo={onUndo} onRedo={vi.fn()} onClear={onClear} onExport={onExport} />);
    await userEvent.click(screen.getByRole('button', { name: 'Rectangle' }));
    expect(store.getState().ui.tool).toBe('rect');
    expect(screen.getByRole('button', { name: 'Rectangle' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByLabelText('Stroke colour #e03131'));
    expect(store.getState().ui.stroke).toBe('#e03131');
    await userEvent.click(screen.getByLabelText('Fill'));
    expect(store.getState().ui.fill).toBe('#e03131');
    fireEvent.change(screen.getByLabelText('Stroke width'), { target: { value: '12' } });
    expect(store.getState().ui.strokeWidth).toBe(12);
    await userEvent.click(screen.getByRole('button', { name: 'Text' }));
    fireEvent.change(screen.getByLabelText('Font size'), { target: { value: '40' } });
    expect(store.getState().ui.fontSize).toBe(40);

    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onClear).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Click to confirm' }));
    expect(onClear).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'SVG' }));
    await userEvent.click(screen.getByRole('button', { name: 'PNG' }));
    expect(onExport.mock.calls).toEqual([['svg'], ['png']]);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onUndo).toHaveBeenCalled();
  });
});

describe('presence + status', () => {
  test('UserList, StatusBar and Toasts', async () => {
    const { store } = renderWithStore(
      <>
        <UserList />
        <StatusBar stats={{ visible: 3, total: 10 }} />
        <Toasts />
      </>
    );
    act(() => {
      store.dispatch(setMe({ userId: 'a' }));
      store.dispatch(setUsers([{ userId: 'a', name: 'Ada Lovelace', color: '#f00' }, ...Array.from({ length: 7 }, (_, i) => ({ userId: `u${i}`, name: `U ${i}`, color: '#00f' }))]));
      store.dispatch(setConnection({ status: 'offline', pending: 2, latency: 12 }));
      store.dispatch(pushToast('Hello', 'warn'));
    });
    expect(screen.getByText('AL')).toHaveClass('me');
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(screen.getByText('8 online')).toBeInTheDocument();
    expect(screen.getByText(/2 queued/)).toBeInTheDocument();
    expect(screen.getByText('3/10 elements')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Hello'));
    expect(screen.queryByText('Hello')).not.toBeInTheDocument();
    expect(initials('')).toBe('?');
  });
});

describe('CanvasBoard', () => {
  const els = {
    r1: { id: 'r1', type: 'rect', x: 10, y: 10, width: 50, height: 50, z: 1 },
    e1: { id: 'e1', type: 'ellipse', x: 100, y: 10, width: 50, height: 30, z: 2, fill: '#ff0000' },
    t1: { id: 't1', type: 'text', x: 10, y: 100, text: 'hello', fontSize: 20, z: 3 },
    s1: { id: 's1', type: 'stroke', x: 0, y: 0, points: [0, 0, 5, 5], z: 4 },
    far: { id: 'far', type: 'rect', x: 50000, y: 50000, width: 10, height: 10, z: 5 },
  };
  function setup(tool = 'select') {
    const session = fakeSession();
    const r = renderWithStore(<CanvasBoard session={session} onStats={vi.fn()} />);
    act(() => {
      r.store.dispatch(resetElements(structuredClone(els)));
      r.store.dispatch({ type: 'ui/setTool', payload: tool });
      r.store.dispatch(setMe({ userId: 'me' }));
    });
    return { ...r, session };
  }
  const stage = (c) => c.querySelector('[data-konva="Stage"]');

  test('renders only elements in the viewport (virtualisation)', () => {
    const { container } = setup();
    const ids = [...container.querySelectorAll('[data-id]')].map((n) => n.dataset.id);
    expect(ids).toEqual(expect.arrayContaining(['r1', 'e1', 't1', 's1']));
    expect(ids).not.toContain('far');
    expect(screen.getByText('hello')).toBeInTheDocument();
  });

  test('keyboard: undo/redo, delete selected, tool shortcuts', () => {
    const { store, session } = setup();
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: 'y', metaKey: true });
    expect(session.undo).toHaveBeenCalledTimes(1);
    expect(session.redo).toHaveBeenCalledTimes(2);
    act(() => store.dispatch(select('r1')));
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(session.submit).toHaveBeenCalledWith(ops.remove('r1'), undefined);
    fireEvent.keyDown(window, { key: 'r' });
    expect(store.getState().ui.tool).toBe('rect');
    fireEvent.keyDown(window, { key: ' ' });
    fireEvent.keyUp(window, { key: ' ' });
    fireEvent.keyDown(window, { key: 'Escape' });
  });

  test('pen tool commits a stroke via draw-stroke with live previews', () => {
    const { container, session } = setup('pen');
    const s = stage(container);
    const fire = (name, x, y) => {
      pointer.x = x;
      pointer.y = y;
      const props = Object.values(s).find((v) => v && typeof v === 'object' && 'onPointerDown' in v);
      return props;
    };
    // drive the mocked Stage's pointer handlers through its React props
    const reactProps = globalThis.__stageProps;
    const tgt = { getStage: () => tgt };
    pointer.x = 10;
    pointer.y = 10;
    act(() => reactProps.onPointerDown({ target: tgt, evt: {} }));
    for (let i = 1; i <= 5; i++) {
      fire('move', 10 + i * 10, 10 + i * 5);
      act(() => reactProps.onPointerMove());
    }
    act(() => reactProps.onPointerUp());
    expect(session.cursor).toHaveBeenCalled();
    expect(session.strokePreview).toHaveBeenCalled();
    const [op, event] = session.submit.mock.calls.at(-1);
    expect(event).toBe('draw-stroke');
    expect(op[0].oi).toMatchObject({ type: 'stroke', x: 10, y: 10, createdBy: 'me' });
    expect(session.endPreview).toHaveBeenCalledWith(op[0].oi.id);
  });

  test('rect tool draws a shape; tiny drags are ignored', () => {
    const { container, session } = setup('rect');
    const s = stage(container);
    const p = globalThis.__stageProps;
    const tgt = { getStage: () => tgt };
    pointer.x = 0;
    pointer.y = 0;
    act(() => p.onPointerDown({ target: tgt, evt: {} }));
    pointer.x = 80;
    pointer.y = 40;
    act(() => p.onPointerMove());
    expect(container.querySelector('[data-konva="Rect"][data-x="0"]')).toBeTruthy(); // dashed draft
    act(() => p.onPointerUp());
    expect(session.submit.mock.calls.at(-1)[0][0].oi).toMatchObject({ type: 'rect', width: 80, height: 40 });
    const n = session.submit.mock.calls.length;
    act(() => p.onPointerDown({ target: tgt, evt: {} }));
    act(() => p.onPointerUp());
    expect(session.submit.mock.calls.length).toBe(n);
  });

  test('text tool opens an editor and commits on Enter', async () => {
    const { container, session } = setup('text');
    const s = stage(container);
    const p = globalThis.__stageProps;
    const tgt = { getStage: () => tgt, id: () => undefined };
    act(() => p.onPointerDown({ target: tgt, evt: {} }));
    act(() => p.onPointerUp());
    const box = await screen.findByLabelText('Text');
    fireEvent.change(box, { target: { value: 'Hi team' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(session.submit.mock.calls.at(-1)[0][0].oi).toMatchObject({ type: 'text', text: 'Hi team' });
  });

  test('eraser removes clicked elements; select selects; double-click edits text', async () => {
    const { container, session, store } = setup('eraser');
    fireEvent.mouseDown(container.querySelector('[data-id="r1"]'));
    expect(session.submit).toHaveBeenCalledWith(ops.remove('r1'), undefined);
    act(() => store.dispatch({ type: 'ui/setTool', payload: 'select' }));
    fireEvent.mouseDown(container.querySelector('[data-id="e1"]'));
    expect(store.getState().ui.selectedId).toBe('e1');
    fireEvent.doubleClick(container.querySelector('[data-id="t1"]'));
    const box = await screen.findByLabelText('Text');
    expect(box).toHaveValue('hello');
    fireEvent.change(box, { target: { value: 'changed' } });
    fireEvent.blur(box);
    expect(session.submit.mock.calls.at(-1)[0]).toEqual(ops.update('t1', { text: 'changed' }));
  });

  test('remote drag previews move the element without touching Redux', () => {
    const { container, session } = setup();
    act(() => session.previews.applyBatch([{ kind: 'drag', userId: 'o', id: 'r1', x: 222, y: 10 }], 'me'));
    expect(container.querySelector('[data-id="r1"]').dataset.x).toBe('222');
    act(() => session.previews.applyBatch([{ kind: 'stroke', userId: 'o', id: 'live', points: [0, 0, 1, 1], stroke: '#000', strokeWidth: 2 }, { kind: 'cursor', userId: 'o', name: 'Otto', color: '#0f0', x: 1, y: 1 }], 'me'));
    expect(screen.getByText('Otto')).toBeInTheDocument();
  });

  test('zoom buttons', async () => {
    setup();
    await userEvent.click(screen.getByLabelText('Zoom in'));
    expect(screen.getByLabelText('Reset zoom')).toHaveTextContent('120%');
    await userEvent.click(screen.getByLabelText('Zoom out'));
    await userEvent.click(screen.getByLabelText('Zoom out'));
    await userEvent.click(screen.getByLabelText('Reset zoom'));
    expect(screen.getByLabelText('Reset zoom')).toHaveTextContent('100%');
  });
});

describe('pages', () => {
  afterEach(() => vi.restoreAllMocks());

  test('AuthPage logs in and redirects', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ token: 'tok', user: { id: '1', name: 'Ada' } }) });
    const { store } = renderWithStore(<AuthPage mode="login" />, { route: '/login', path: '/login' });
    await userEvent.type(screen.getByLabelText('Email'), 'ada@x.dev');
    await userEvent.type(screen.getByLabelText('Password'), 'secret');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(store.getState().auth.token).toBe('tok'));
    expect(await screen.findByTestId('other-route')).toBeInTheDocument();
  });

  test('AuthPage shows server errors on register', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'email already registered' }) });
    renderWithStore(<AuthPage mode="register" />, { route: '/register', path: '/register' });
    await userEvent.type(screen.getByLabelText('Name'), 'Ada');
    await userEvent.type(screen.getByLabelText('Email'), 'ada@x.dev');
    await userEvent.type(screen.getByLabelText('Password'), 'password1');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('email already registered');
  });

  test('RoomsPage lists, creates and joins boards', async () => {
    global.fetch = vi.fn(async (url, init) => {
      if (init?.method === 'POST') return { ok: true, status: 201, json: async () => ({ room: { roomId: 'newroom', accessCode: 'abcd1234' } }) };
      return {
        ok: true,
        status: 200,
        json: async () => ({ rooms: [{ roomId: 'r1', name: 'Retro', isPrivate: true, memberCount: 2, owner: 'u1' }] }),
      };
    });
    renderWithStore(<RoomsPage />, { preloadedState: authed, route: '/', path: '/' });
    expect(await screen.findByText('Retro')).toBeInTheDocument();
    expect(screen.getByText(/Private · 2 members · yours/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Board name'), 'Plan');
    await userEvent.click(screen.getByLabelText('Private'));
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByTestId('other-route')).toBeInTheDocument();
    expect(JSON.parse(fetch.mock.calls.at(-1)[1].body)).toEqual({ name: 'Plan', isPrivate: true });
  });

  test('RoomsPage join accepts a share link; 401 expires the session', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) });
    const { store } = renderWithStore(<RoomsPage />, { preloadedState: authed, route: '/', path: '/' });
    await waitFor(() => expect(store.getState().auth.token).toBeNull());
    await userEvent.type(screen.getByLabelText('Board ID'), 'https://x.dev/board/abc123?code=deadbeef');
    await userEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByTestId('other-route')).toBeInTheDocument();
  });

  test('BoardPage wires toolbar actions to the session', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ room: { name: 'Roadmap', isPrivate: true, accessCode: 'c0de' } }) });
    const session = fakeSession();
    const factory = vi.fn(() => session);
    const store = makeStore(authed);
    const { unmount } = render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/board/room42?code=c0de']}>
          <BoardPageRoute factory={factory} />
        </MemoryRouter>
      </Provider>
    );
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ roomId: 'room42', code: 'c0de', token: 't' }));
    expect(await screen.findByText('Roadmap')).toBeInTheDocument();
    expect(screen.getByText('Private')).toBeInTheDocument();
    act(() => store.dispatch(resetElements({ a: { id: 'a', type: 'rect', x: 0, y: 0, width: 1, height: 1, z: 1 } })));
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await userEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(session.undo).toHaveBeenCalled();
    expect(session.redo).toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await userEvent.click(screen.getByRole('button', { name: 'Click to confirm' }));
    expect(session.submit).toHaveBeenCalledWith(ops.removeMany(['a']));
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'SVG' }));
    await userEvent.click(screen.getByRole('button', { name: 'PNG' })); // no canvas in jsdom -> toast
    expect(await screen.findByText(/Export failed/)).toBeInTheDocument();
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue() } });
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('/board/room42?code=c0de'));
    unmount();
    expect(session.dispose).toHaveBeenCalled();
  });

  test('routes redirect unauthenticated users to login', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/board/x']}>
          <AppRoutes />
        </MemoryRouter>
      </Provider>
    );
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });
});

import { Routes, Route } from 'react-router-dom';
function BoardPageRoute({ factory }) {
  return (
    <Routes>
      <Route path="/board/:roomId" element={<BoardPage sessionFactory={factory} />} />
    </Routes>
  );
}

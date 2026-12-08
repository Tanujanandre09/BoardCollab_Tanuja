import { render } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { makeStore } from '../store/index.js';

export function renderWithStore(ui, { preloadedState, route = '/', path = '*' } = {}) {
  const store = makeStore(preloadedState);
  const utils = render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route path={path} element={ui} />
          <Route path="*" element={<div data-testid="other-route" />} />
        </Routes>
      </MemoryRouter>
    </Provider>
  );
  return { store, ...utils };
}

/** Minimal Socket.IO client double driven by a handler map. */
export function fakeSocket(handlers = {}) {
  const listeners = new Map();
  const sent = [];
  const socket = {
    connected: false,
    sent,
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return socket;
    },
    emit(ev, payload, ack) {
      sent.push({ ev, payload });
      const h = handlers[ev];
      if (h) Promise.resolve().then(() => ack?.(h(payload)));
      return socket;
    },
    get volatile() {
      return socket;
    },
    fire(ev, ...args) {
      (listeners.get(ev) || []).forEach((fn) => fn(...args));
    },
    connect() {
      socket.connected = true;
      socket.fire('connect');
      return socket;
    },
    disconnect() {
      socket.connected = false;
      socket.fire('disconnect');
      return socket;
    },
  };
  return socket;
}

export const flush = () => new Promise((r) => setTimeout(r, 0));

export const authed = { auth: { token: 't', user: { id: 'u1', name: 'Ada', email: 'a@x.dev' }, status: 'idle', error: null } };

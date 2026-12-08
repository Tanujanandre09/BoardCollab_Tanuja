// Glue between Socket.IO, the OT SyncClient, Redux and offline storage for
// one open board.

import { io } from 'socket.io-client';
import { SyncClient, touchedIds } from '@boardcollab/shared';
import { applyOps, resetElements } from '../store/canvasSlice.js';
import { setConnection, setUsers, setMe, pushToast } from '../store/uiSlice.js';
import { sessionExpired } from '../store/authSlice.js';
import { createPreviewStore } from '../lib/previewStore.js';
import { saveRoomState, loadRoomState } from '../lib/offlineStore.js';
import { throttle } from '../lib/geometry.js';
import { API_URL } from '../lib/api.js';

const CLIENT_ID_KEY = 'boardcollab.clientId';
function clientId() {
  try {
    let id = sessionStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return Math.random().toString(36).slice(2, 10);
  }
}

export function createBoardSession({
  roomId,
  token,
  code,
  dispatch,
  socketFactory = (url, opts) => io(url, opts),
  heartbeatMs = 30_000,
  persistMs = 1000,
}) {
  const previews = createPreviewStore();
  let me = null;
  let disposed = false;

  const socket = socketFactory(API_URL || undefined, {
    auth: { token },
    // Websocket-only: no sticky sessions needed behind a round-robin LB.
    transports: ['websocket'],
    reconnectionDelay: 500,
    reconnectionDelayMax: 5000,
  });

  const persist = throttle(() => {
    if (!disposed || sync.pending.length) saveRoomState(roomId, sync.snapshot());
  }, persistMs);

  const updatePending = () => dispatch(setConnection({ pending: sync.pendingCount, rev: sync.rev }));

  const sync = new SyncClient({
    roomId,
    joinExtra: code ? { code } : {},
    clientId: clientId(),
    emit: (event, payload, ack) => socket.emit(event, payload, ack),
    onApply: (op, meta) => {
      dispatch(applyOps(op));
      if (meta.remote || meta.own) previews.settle(touchedIds(op));
      updatePending();
      persist();
    },
    onReset: (doc) => {
      dispatch(resetElements(doc));
      updatePending();
      persist();
    },
    onEvent: (e) => {
      switch (e.type) {
        case 'joined':
          if (e.user) {
            me = e.user;
            dispatch(setMe(e.user));
          }
          dispatch(setConnection({ status: 'online', rev: e.rev }));
          break;
        case 'ack':
          dispatch(setConnection({ latency: e.latency }));
          break;
        case 'rejected':
          dispatch(pushToast(`Change rejected by server (${e.error}) — rolled back`, 'error'));
          break;
        case 'noop':
          if (e.reason === 'conflict') dispatch(pushToast(`Nothing to ${e.kind}: those changes were edited by someone else`, 'warn'));
          break;
        case 'applied':
          if (e.skipped) dispatch(pushToast(`${e.kind === 'undo' ? 'Undo' : 'Redo'} kept ${e.skipped} newer edit(s) by collaborators`, 'info'));
          break;
        case 'join-error':
          dispatch(setConnection({ status: 'error' }));
          dispatch(pushToast(joinErrorText(e.error), 'error'));
          break;
        case 'gap':
          dispatch(setConnection({ status: 'syncing' }));
          break;
        case 'stalled':
          // half-open socket: force a fresh connection (op is replayed idempotently)
          socket.disconnect();
          socket.connect();
          break;
        default:
      }
      updatePending();
      persist();
    },
  });


  socket.on('connect', () => {
    sync.setConnected(true);
    dispatch(setConnection({ status: 'syncing' }));
    restored.finally(() => sync.join());
  });
  socket.on('disconnect', () => {
    sync.setConnected(false);
    dispatch(setConnection({ status: 'offline' }));
    previews.clear();
  });
  socket.on('connect_error', (err) => {
    if (err?.message === 'unauthorized') {
      dispatch(sessionExpired());
      socket.disconnect();
    } else dispatch(setConnection({ status: 'offline' }));
  });
  socket.on('op', (msg) => sync.receive(msg));
  socket.on('previews', (batch) => previews.applyBatch(batch, me?.userId));
  socket.on('presence', ({ users }) => dispatch(setUsers(users)));
  socket.on('resync', () => {
    dispatch(pushToast('Board was updated externally — reloading', 'info'));
    sync.join();
  });

  // Browser connectivity events: go offline immediately instead of waiting
  // for the transport ping timeout, and reconnect as soon as we're back.
  const onOffline = () => socket.disconnect();
  const onOnline = () => socket.connected || socket.connect();
  if (typeof window !== 'undefined') {
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
  }

  // Application-level heartbeat (Socket.IO also pings at the transport level).
  const beat = () => {
    if (!socket.connected) return;
    const t = performance.now();
    socket.emit('heartbeat', { t }, () => dispatch(setConnection({ latency: Math.round(performance.now() - t) })));
  };
  const hbTimer = setInterval(beat, heartbeatMs);
  const pruneTimer = setInterval(() => previews.prune(), 2000);

  // Restore offline state (if any) before the socket comes up.
  const restored = loadRoomState(roomId).then((saved) => {
    if (saved && !disposed && !sync.joined) {
      sync.restore(saved);
      if (sync.pendingCount) dispatch(pushToast(`${sync.pendingCount} offline change(s) will sync when connected`, 'info'));
    }
  });

  const sendPreview = (p) => socket.connected && socket.volatile.emit('preview', p);
  const cursor = throttle((x, y) => sendPreview({ kind: 'cursor', x, y }), 50);
  const drag = throttle((p) => sendPreview({ kind: 'drag', ...p }), 40);

  return {
    previews,
    restored,
    get sync() {
      return sync;
    },
    get socket() {
      return socket;
    },
    submit: (op, event) => sync.submit(op, event),
    undo: () => sync.undo(),
    redo: () => sync.redo(),
    cursor,
    drag,
    strokePreview: (p) => sendPreview({ kind: 'stroke', ...p }),
    endPreview: (id) => {
      drag.flush();
      sendPreview({ kind: 'end', id });
    },
    ping: beat,
    dispose() {
      disposed = true;
      clearInterval(hbTimer);
      clearInterval(pruneTimer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', onOffline);
        window.removeEventListener('online', onOnline);
      }
      persist.flush();
      saveRoomState(roomId, sync.snapshot());
      sync.dispose();
      socket.emit('leave-room');
      socket.disconnect();
    },
  };
}

export function joinErrorText(err) {
  switch (err) {
    case 'forbidden':
      return 'This board is private. Ask the owner for the access code.';
    case 'not-found':
      return 'Board not found.';
    case 'unauthorized':
      return 'Session expired. Please sign in again.';
    default:
      return `Could not join the board (${err}).`;
  }
}

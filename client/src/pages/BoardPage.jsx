import { useCallback, useEffect, useMemo, useState } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ops } from '@boardcollab/shared';
import CanvasBoard from '../components/CanvasBoard.jsx';
import Toolbar from '../components/Toolbar.jsx';
import UserList from '../components/UserList.jsx';
import StatusBar, { Toasts } from '../components/StatusBar.jsx';
import { createBoardSession } from '../sync/boardSession.js';
import { clearLocal } from '../store/canvasSlice.js';
import { resetBoardUi, pushToast, setRoom } from '../store/uiSlice.js';
import { exportPng, exportSvg } from '../lib/exporters.js';
import { api } from '../lib/api.js';

export default function BoardPage({ sessionFactory = createBoardSession }) {
  const { roomId } = useParams();
  const [params] = useSearchParams();
  const code = params.get('code') || undefined;
  const token = useSelector((s) => s.auth.token);
  const room = useSelector((s) => s.ui.room);
  const dispatch = useDispatch();
  const store = useStore();
  const [session, setSession] = useState(null);
  const [stats, setStats] = useState(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    dispatch(clearLocal());
    dispatch(resetBoardUi());
    const s = sessionFactory({ roomId, token, code, dispatch });
    setSession(s);
    // Room metadata for the header (best effort; the board itself syncs over the socket).
    api(`/rooms/${roomId}?meta=1${code ? `&code=${code}` : ''}`, { token })
      .then((r) => dispatch(setRoom(r.room)))
      .catch(() => {});
    return () => {
      s.dispose();
      setSession(null);
    };
  }, [roomId, token, code, dispatch, sessionFactory]);

  const onExport = useCallback(
    async (format) => {
      const { byId } = store.getState().canvas;
      try {
        if (format === 'svg') exportSvg(byId, room?.name);
        else await exportPng(byId, room?.name);
      } catch (e) {
        dispatch(pushToast(`Export failed: ${e.message}`, 'error'));
      }
    },
    [store, room, dispatch]
  );

  const onClear = useCallback(() => {
    const ids = store.getState().canvas.order;
    if (ids.length) session?.submit(ops.removeMany(ids));
  }, [store, session]);

  const shareLink = useMemo(() => {
    const base = `${window.location.origin}/board/${roomId}`;
    return room?.accessCode ? `${base}?code=${room.accessCode}` : base;
  }, [roomId, room]);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(shareLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      dispatch(pushToast(shareLink, 'info'));
    }
  };

  return (
    <div className="board-page">
      <header className="topbar">
        <Link to="/" className="brand" aria-label="All boards">
          <img src="/favicon.svg" alt="" width="26" height="26" />
        </Link>
        <div className="board-title">
          <strong>{room?.name || 'Board'}</strong>
          {room?.isPrivate && <span className="badge">Private</span>}
        </div>
        <button type="button" className="text-btn" onClick={copyLink} title={shareLink}>
          {copied ? 'Link copied' : 'Share'}
        </button>
        <div className="spacer" />
        <UserList />
      </header>
      <Toolbar onUndo={() => session?.undo()} onRedo={() => session?.redo()} onClear={onClear} onExport={onExport} />
      <CanvasBoard session={session} onStats={setStats} />
      <StatusBar stats={stats} />
      <Toasts />
    </div>
  );
}

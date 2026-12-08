import { useCallback, useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api.js';
import { logout, sessionExpired } from '../store/authSlice.js';

export default function RoomsPage() {
  const { token, user } = useSelector((s) => s.auth);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [rooms, setRooms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [name, setName] = useState('');
  const [isPrivate, setIsPrivate] = useState(false);
  const [joinId, setJoinId] = useState('');
  const [joinCode, setJoinCode] = useState('');

  const handleErr = useCallback(
    (e) => {
      if (e.status === 401) dispatch(sessionExpired());
      else setError(e.message);
    },
    [dispatch]
  );

  const refresh = useCallback(async () => {
    try {
      const res = await api('/rooms', { token });
      setRooms(res.rooms);
      setError(null);
    } catch (e) {
      handleErr(e);
    } finally {
      setLoading(false);
    }
  }, [token, handleErr]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const create = async (e) => {
    e.preventDefault();
    try {
      const { room } = await api('/rooms', { method: 'POST', token, body: { name: name.trim(), isPrivate } });
      navigate(`/board/${room.roomId}${room.accessCode ? `?code=${room.accessCode}` : ''}`);
    } catch (err) {
      handleErr(err);
    }
  };

  const join = (e) => {
    e.preventDefault();
    let id = joinId.trim();
    let code = joinCode.trim();
    // accept a full share link too
    const m = id.match(/board\/([A-Za-z0-9_-]+)(?:\?code=([0-9a-f]+))?/);
    if (m) {
      id = m[1];
      code = code || m[2] || '';
    }
    if (id) navigate(`/board/${id}${code ? `?code=${code}` : ''}`);
  };

  return (
    <div className="rooms-page">
      <header className="topbar">
        <div className="brand">
          <img src="/favicon.svg" alt="" width="28" height="28" />
          <strong>BoardCollab</strong>
        </div>
        <div className="spacer" />
        <span className="muted">{user?.name}</span>
        <button type="button" className="text-btn" onClick={() => dispatch(logout())}>
          Sign out
        </button>
      </header>

      <main className="rooms-main">
        <section className="card">
          <h2>New board</h2>
          <form className="row" onSubmit={create}>
            <input placeholder="Board name" aria-label="Board name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
            <label className="field">
              <input type="checkbox" checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} />
              Private
            </label>
            <button className="primary" type="submit">
              Create
            </button>
          </form>
          <h3>Join a board</h3>
          <form className="row" onSubmit={join}>
            <input placeholder="Board ID or share link" aria-label="Board ID" value={joinId} onChange={(e) => setJoinId(e.target.value)} />
            <input placeholder="Access code (private)" aria-label="Access code" value={joinCode} onChange={(e) => setJoinCode(e.target.value)} />
            <button type="submit">Join</button>
          </form>
        </section>

        <section className="card">
          <div className="row between">
            <h2>Boards</h2>
            <button type="button" className="text-btn" onClick={refresh}>
              Refresh
            </button>
          </div>
          {error && <p className="error">{error}</p>}
          {loading ? (
            <p className="muted">Loading…</p>
          ) : rooms.length === 0 ? (
            <p className="muted">No boards yet — create the first one.</p>
          ) : (
            <ul className="room-list">
              {rooms.map((r) => (
                <li key={r.roomId}>
                  <button type="button" className="room-item" onClick={() => navigate(`/board/${r.roomId}`)}>
                    <span className="room-name">{r.name}</span>
                    <span className="muted small">
                      {r.isPrivate ? '🔒 Private' : 'Public'} · {r.memberCount} member{r.memberCount === 1 ? '' : 's'}
                      {r.owner === user?.id ? ' · yours' : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}

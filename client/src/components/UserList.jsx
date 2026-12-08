import { useSelector } from 'react-redux';

export default function UserList() {
  const users = useSelector((s) => s.ui.users);
  const me = useSelector((s) => s.ui.me);
  const MAX = 6;
  const shown = users.slice(0, MAX);
  return (
    <div className="user-list" aria-label="People on this board">
      {shown.map((u) => (
        <span
          key={u.userId}
          className={`avatar ${me?.userId === u.userId ? 'me' : ''}`}
          style={{ background: u.color }}
          title={me?.userId === u.userId ? `${u.name} (you)` : u.name}
        >
          {initials(u.name)}
        </span>
      ))}
      {users.length > MAX && <span className="avatar more">+{users.length - MAX}</span>}
      <span className="user-count">{users.length} online</span>
    </div>
  );
}

export function initials(name = '') {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts[1]?.[0] || '')).toUpperCase();
}

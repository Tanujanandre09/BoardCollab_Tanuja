import { useEffect } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { dismissToast } from '../store/uiSlice.js';

const LABELS = {
  connecting: 'Connecting…',
  syncing: 'Syncing…',
  online: 'Live',
  offline: 'Offline',
  error: 'Error',
};

export default function StatusBar({ stats }) {
  const { status, latency, pending, rev } = useSelector((s) => s.ui.connection);
  return (
    <div className="status-bar" role="status">
      <span className={`dot ${status}`} />
      <span>{LABELS[status] || status}</span>
      {status === 'offline' && <span className="offline-note">changes are saved locally{pending ? ` · ${pending} queued` : ''}</span>}
      {status !== 'offline' && pending > 0 && <span>{pending} sending</span>}
      {latency != null && <span>{latency} ms</span>}
      <span className="sep" />
      {stats && (
        <span title="Rendered / total elements (viewport virtualisation)">
          {stats.visible}/{stats.total} elements
        </span>
      )}
      <span title="Document revision">rev {rev}</span>
    </div>
  );
}

export function Toasts() {
  const toasts = useSelector((s) => s.ui.toasts);
  const dispatch = useDispatch();
  useEffect(() => {
    if (!toasts.length) return undefined;
    const t = setTimeout(() => dispatch(dismissToast(toasts[0].id)), 4000);
    return () => clearTimeout(t);
  }, [toasts, dispatch]);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone}`} onClick={() => dispatch(dismissToast(t.id))}>
          {t.message}
        </div>
      ))}
    </div>
  );
}

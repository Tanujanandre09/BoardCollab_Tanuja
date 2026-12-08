import { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { setTool, setStroke, setFill, setStrokeWidth, setFontSize, PALETTE } from '../store/uiSlice.js';

const TOOL_DEFS = [
  { id: 'select', label: 'Select', key: 'V', icon: 'M4 3l14 7-6 2-2 6z' },
  { id: 'pan', label: 'Pan', key: 'H', icon: 'M12 3v18M3 12h18M12 3l-3 3m3-3l3 3M12 21l-3-3m3 3l3-3M3 12l3-3m-3 3l3 3m15-3l-3-3m3 3l-3 3' },
  { id: 'pen', label: 'Pen', key: 'P', icon: 'M4 20c3-1 4-4 6-6l8-8 2 2-8 8c-2 2-5 3-6 6' },
  { id: 'rect', label: 'Rectangle', key: 'R', icon: 'M4 6h16v12H4z' },
  { id: 'ellipse', label: 'Ellipse', key: 'O', icon: 'M12 5c5 0 9 3 9 7s-4 7-9 7-9-3-9-7 4-7 9-7z' },
  { id: 'text', label: 'Text', key: 'T', icon: 'M5 5h14M12 5v14M9 19h6' },
  { id: 'eraser', label: 'Eraser', key: 'E', icon: 'M7 20h10M4 15l8-8 6 6-5 5H8z' },
];

function Icon({ d }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export default function Toolbar({ onUndo, onRedo, onClear, onExport }) {
  const dispatch = useDispatch();
  const { tool, stroke, fill, strokeWidth, fontSize } = useSelector((s) => s.ui);
  const [confirmClear, setConfirmClear] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  const clear = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      timer.current = setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    clearTimeout(timer.current);
    setConfirmClear(false);
    onClear();
  };

  return (
    <div className="toolbar" role="toolbar" aria-label="Drawing tools">
      <div className="tool-group">
        {TOOL_DEFS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`tool ${tool === t.id ? 'active' : ''}`}
            title={`${t.label} (${t.key})`}
            aria-label={t.label}
            aria-pressed={tool === t.id}
            onClick={() => dispatch(setTool(t.id))}
          >
            <Icon d={t.icon} />
          </button>
        ))}
      </div>

      <div className="tool-group" aria-label="Colour">
        {PALETTE.map((c) => (
          <button
            key={c}
            type="button"
            className={`swatch ${stroke === c ? 'active' : ''}`}
            style={{ background: c }}
            aria-label={`Stroke colour ${c}`}
            onClick={() => dispatch(setStroke(c))}
          />
        ))}
        <input type="color" aria-label="Custom stroke colour" value={stroke} onChange={(e) => dispatch(setStroke(e.target.value))} />
      </div>

      <div className="tool-group">
        <label className="field" title="Fill shapes with the current colour">
          <input
            type="checkbox"
            checked={fill !== 'transparent'}
            onChange={(e) => dispatch(setFill(e.target.checked ? `${stroke.slice(0, 7)}` : 'transparent'))}
          />
          Fill
        </label>
        {fill !== 'transparent' && (
          <input type="color" aria-label="Fill colour" value={fill.slice(0, 7)} onChange={(e) => dispatch(setFill(e.target.value))} />
        )}
        <label className="field">
          Width
          <input type="range" min="1" max="30" value={strokeWidth} aria-label="Stroke width" onChange={(e) => dispatch(setStrokeWidth(e.target.value))} />
        </label>
        {tool === 'text' && (
          <label className="field">
            Size
            <input type="number" min="8" max="200" value={fontSize} aria-label="Font size" onChange={(e) => dispatch(setFontSize(e.target.value))} />
          </label>
        )}
      </div>

      <div className="tool-group">
        <button type="button" className="tool" title="Undo your last change (Ctrl+Z)" aria-label="Undo" onClick={onUndo}>
          <Icon d="M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3" />
        </button>
        <button type="button" className="tool" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" onClick={onRedo}>
          <Icon d="M15 14l5-5-5-5M20 9H10a6 6 0 000 12h3" />
        </button>
        <button type="button" className={`text-btn ${confirmClear ? 'danger' : ''}`} onClick={clear}>
          {confirmClear ? 'Click to confirm' : 'Clear'}
        </button>
        <button type="button" className="text-btn" onClick={() => onExport('png')}>
          PNG
        </button>
        <button type="button" className="text-btn" onClick={() => onExport('svg')}>
          SVG
        </button>
      </div>
    </div>
  );
}

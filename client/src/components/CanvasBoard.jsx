import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Stage, Layer, Line, Rect, Ellipse, Transformer, Group, Text, Path } from 'react-konva';
import { ops } from '@boardcollab/shared';
import ElementShape from './ElementShape.jsx';
import { cullVisible, viewportRect, simplifyPoints, normalizeRect, round2 } from '../lib/geometry.js';
import { usePreview } from '../lib/previewStore.js';
import { select, setTool } from '../store/uiSlice.js';
import { selectMaxZ } from '../store/canvasSlice.js';

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const MIN_SCALE = 0.05;
const MAX_SCALE = 8;
const SHORTCUTS = { v: 'select', h: 'pan', p: 'pen', r: 'rect', o: 'ellipse', t: 'text', e: 'eraser' };

export default function CanvasBoard({ session, onStats }) {
  const dispatch = useDispatch();
  const { byId, order } = useSelector((s) => s.canvas);
  const { tool, stroke, fill, strokeWidth, fontSize, selectedId, me } = useSelector((s) => s.ui);
  const maxZ = useSelector(selectMaxZ);
  const previews = session?.previews;

  const containerRef = useRef(null);
  const stageRef = useRef(null);
  const liveLineRef = useRef(null);
  const trRef = useRef(null);
  const drawing = useRef(null);
  const erased = useRef(new Set());

  const [size, setSize] = useState({ width: 800, height: 600 });
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [draft, setDraft] = useState(null);
  const [editor, setEditor] = useState(null);
  const [spacePan, setSpacePan] = useState(false);

  // ---------------------------------------------------------------- sizing
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const update = () => setSize({ width: el.clientWidth || 800, height: el.clientHeight || 600 });
    update();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---------------------------------------------------------------- virtualisation
  const keep = useMemo(() => new Set(selectedId ? [selectedId] : []), [selectedId]);
  const visibleIds = useMemo(
    () => cullVisible(order, byId, viewportRect(viewport, size.width, size.height), keep),
    [order, byId, viewport, size, keep]
  );
  useEffect(() => {
    onStats?.({ total: order.length, visible: visibleIds.length, zoom: viewport.scale });
  }, [order.length, visibleIds.length, viewport.scale, onStats]);

  // ---------------------------------------------------------------- selection
  useEffect(() => {
    const tr = trRef.current;
    if (!tr) return;
    const node = selectedId && tool === 'select' ? stageRef.current?.findOne(`#${selectedId}`) : null;
    tr.nodes(node ? [node] : []);
    tr.getLayer()?.batchDraw();
  }, [selectedId, tool, visibleIds, byId]);

  useEffect(() => {
    if (selectedId && !byId[selectedId]) dispatch(select(null)); // deleted by someone else
  }, [byId, selectedId, dispatch]);

  // ---------------------------------------------------------------- helpers
  const boardPos = () => stageRef.current?.getRelativePointerPosition() || { x: 0, y: 0 };
  const styleProps = () => ({ stroke, strokeWidth, ...(fill !== 'transparent' && { fill }) });
  const baseProps = () => ({ z: maxZ + 1, createdBy: me?.userId, createdAt: Date.now() });

  const submit = useCallback((op, event) => session?.submit(op, event), [session]);

  const removeElement = useCallback(
    (id) => {
      if (erased.current.has(id)) return;
      erased.current.add(id);
      submit(ops.remove(id));
    },
    [submit]
  );

  const onSelect = useCallback((id) => dispatch(select(id)), [dispatch]);

  const onDragMove = useCallback(
    (id, node) => session?.drag({ id, x: round2(node.x()), y: round2(node.y()) }),
    [session]
  );
  const onDragEnd = useCallback(
    (id, node) => {
      session?.endPreview(id);
      submit(ops.update(id, { x: round2(node.x()), y: round2(node.y()) }));
    },
    [session, submit]
  );

  const onTransformEnd = () => {
    const node = trRef.current?.nodes()[0];
    if (!node) return;
    const el = byId[node.id()];
    if (!el) return;
    const sx = node.scaleX();
    const sy = node.scaleY();
    node.scaleX(1);
    node.scaleY(1);
    const props = { x: round2(node.x()), y: round2(node.y()), rotation: round2(node.rotation()) };
    if (el.type === 'stroke') props.points = el.points.map((v, i) => round2(i % 2 === 0 ? v * sx : v * sy));
    else if (el.type === 'text') {
      props.fontSize = Math.max(8, Math.min(400, round2((el.fontSize || 20) * sy)));
      if (el.width) props.width = round2(el.width * sx);
    } else {
      props.width = Math.max(2, round2(el.width * sx));
      props.height = Math.max(2, round2(el.height * sy));
    }
    session?.endPreview(el.id);
    submit(ops.update(el.id, props));
  };

  // ---------------------------------------------------------------- pointer input
  const panning = tool === 'pan' || spacePan;

  const onPointerDown = (e) => {
    if (panning || editor) return;
    const pos = boardPos();
    erased.current = new Set();
    if (tool === 'select' && e.target === e.target.getStage()) dispatch(select(null));
    if (tool === 'pen') {
      const id = newId();
      drawing.current = { kind: 'stroke', id, ox: pos.x, oy: pos.y, points: [0, 0], sent: 0, lastSend: 0 };
      const node = liveLineRef.current;
      if (node) {
        node.position({ x: pos.x, y: pos.y });
        node.points([0, 0]);
        node.stroke(stroke);
        node.strokeWidth(strokeWidth);
        node.visible(true);
        node.getLayer().batchDraw();
      }
    } else if (tool === 'rect' || tool === 'ellipse') {
      drawing.current = { kind: tool, id: newId(), x0: pos.x, y0: pos.y };
      setDraft({ type: tool, x: pos.x, y: pos.y, width: 0, height: 0 });
    } else if (tool === 'text') {
      // Open the editor on pointer-up: opening it on pointer-down lets the
      // browser's mousedown focus handling immediately blur the textarea.
      const hit = e.target !== e.target.getStage() && byId[e.target.id()]?.type === 'text' ? byId[e.target.id()] : null;
      drawing.current = { kind: 'text', existing: hit, pos };
    }
  };

  const sendStrokeChunk = (d, force) => {
    const now = Date.now();
    if (!force && now - d.lastSend < 40) return;
    const chunk = d.points.slice(d.sent);
    if (!chunk.length) return;
    const abs = chunk.map((v, i) => round2(v + (i % 2 === 0 ? d.ox : d.oy)));
    session?.strokePreview({ id: d.id, points: abs, append: d.sent > 0, stroke, strokeWidth });
    d.sent = d.points.length;
    d.lastSend = now;
  };

  const onPointerMove = () => {
    const pos = boardPos();
    session?.cursor(round2(pos.x), round2(pos.y));
    const d = drawing.current;
    if (!d || d.kind === 'text') return;
    if (d.kind === 'stroke') {
      const px = pos.x - d.ox;
      const py = pos.y - d.oy;
      const lx = d.points[d.points.length - 2];
      const ly = d.points[d.points.length - 1];
      if (Math.hypot(px - lx, py - ly) * viewport.scale < 1.5) return;
      d.points.push(round2(px), round2(py));
      const node = liveLineRef.current;
      if (node) {
        node.points(d.points);
        node.getLayer().batchDraw();
      }
      sendStrokeChunk(d);
    } else {
      setDraft({ type: d.kind, ...normalizeRect(d.x0, d.y0, pos.x, pos.y) });
    }
  };

  const onPointerUp = () => {
    const d = drawing.current;
    drawing.current = null;
    if (!d) return;
    if (d.kind === 'text') {
      openEditor(d.existing, d.pos);
      return;
    }
    if (d.kind === 'stroke') {
      sendStrokeChunk(d, true);
      const node = liveLineRef.current;
      node?.visible(false);
      node?.getLayer().batchDraw();
      const points = simplifyPoints(d.points, 0.6 / viewport.scale).slice(0, 4000);
      submit(
        ops.add({ id: d.id, type: 'stroke', x: round2(d.ox), y: round2(d.oy), points, ...styleProps(), fill: undefined, ...baseProps() }),
        'draw-stroke'
      );
      session?.endPreview(d.id);
    } else {
      const pos = boardPos();
      const r = normalizeRect(d.x0, d.y0, pos.x, pos.y);
      setDraft(null);
      if (r.width < 3 && r.height < 3) return;
      submit(
        ops.add({
          id: d.id,
          type: d.kind,
          x: round2(r.x),
          y: round2(r.y),
          width: round2(Math.max(r.width, 3)),
          height: round2(Math.max(r.height, 3)),
          ...styleProps(),
          ...baseProps(),
        })
      );
    }
  };

  // ---------------------------------------------------------------- text editing
  const openEditor = (existing, pos) => {
    if (existing) setEditor({ id: existing.id, x: existing.x, y: existing.y, value: existing.text, fontSize: existing.fontSize || 20 });
    else setEditor({ id: null, x: pos.x, y: pos.y, value: '', fontSize });
  };
  const onDblClick = (e) => {
    const el = byId[e.target.id()];
    if (el?.type === 'text') openEditor(el);
  };
  const commitEditor = () => {
    const ed = editor;
    setEditor(null);
    if (!ed) return;
    const text = ed.value.replace(/\s+$/, '');
    if (ed.id) {
      if (!text) submit(ops.remove(ed.id));
      else if (byId[ed.id] && byId[ed.id].text !== text) submit(ops.update(ed.id, { text }));
    } else if (text) {
      submit(ops.add({ id: newId(), type: 'text', x: round2(ed.x), y: round2(ed.y), text, fontSize: ed.fontSize, stroke, ...(fill !== 'transparent' && { fill }), ...baseProps() }));
    }
  };

  // ---------------------------------------------------------------- zoom / pan
  const onWheel = (e) => {
    e.evt.preventDefault();
    const stage = stageRef.current;
    const pointer = stage.getPointerPosition();
    if (!pointer) return;
    const factor = e.evt.deltaY > 0 ? 1 / 1.1 : 1.1;
    setViewport((v) => {
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor));
      const bx = (pointer.x - v.x) / v.scale;
      const by = (pointer.y - v.y) / v.scale;
      return { scale, x: pointer.x - bx * scale, y: pointer.y - by * scale };
    });
  };
  const rafRef = useRef(0);
  const onStageDrag = (e) => {
    if (e.target !== stageRef.current) return; // shape drags bubble here too
    const { x, y } = e.target.position();
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => setViewport((v) => ({ ...v, x, y })));
  };

  // ---------------------------------------------------------------- keyboard
  useEffect(() => {
    const isTyping = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    const down = (e) => {
      if (isTyping(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) session?.redo();
        else session?.undo();
      } else if (mod && key === 'y') {
        e.preventDefault();
        session?.redo();
      } else if ((key === 'delete' || key === 'backspace') && selectedId) {
        e.preventDefault();
        submit(ops.remove(selectedId));
        dispatch(select(null));
      } else if (key === 'escape') dispatch(select(null));
      else if (key === ' ' && !e.repeat) {
        e.preventDefault();
        setSpacePan(true);
      } else if (!mod && SHORTCUTS[key]) dispatch(setTool(SHORTCUTS[key]));
    };
    const up = (e) => {
      if (e.key === ' ') setSpacePan(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [session, selectedId, submit, dispatch]);

  const interactive = tool === 'select' || tool === 'eraser' || tool === 'text';
  const cursorStyle = panning ? 'grab' : tool === 'select' ? 'default' : tool === 'eraser' ? 'cell' : tool === 'text' ? 'text' : 'crosshair';

  return (
    <div
      ref={containerRef}
      className="canvas-wrap"
      data-testid="canvas-board"
      style={{
        cursor: cursorStyle,
        // dot grid follows pan/zoom (hidden when zoomed far out)
        backgroundPosition: `${viewport.x}px ${viewport.y}px`,
        backgroundSize: `${22 * viewport.scale}px ${22 * viewport.scale}px`,
        ...(viewport.scale < 0.35 && { backgroundImage: 'none' }),
      }}
    >
      <Stage
        ref={stageRef}
        width={size.width}
        height={size.height}
        x={viewport.x}
        y={viewport.y}
        scaleX={viewport.scale}
        scaleY={viewport.scale}
        draggable={panning}
        onDragMove={onStageDrag}
        onDragEnd={onStageDrag}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
        onDblClick={onDblClick}
        onDblTap={onDblClick}
      >
        <Layer listening={interactive}>
          {visibleIds.map((id) => (
            <ElementShape
              key={id}
              el={byId[id]}
              previews={previews}
              interactive={interactive}
              draggable={tool === 'select'}
              onSelect={tool === 'select' ? onSelect : undefined}
              onErase={tool === 'eraser' ? removeElement : undefined}
              onDragMove={onDragMove}
              onDragEnd={onDragEnd}
            />
          ))}
          <Transformer
            ref={trRef}
            rotateEnabled
            flipEnabled={false}
            ignoreStroke
            onTransform={() => {
              const n = trRef.current?.nodes()[0];
              if (n) session?.drag({ id: n.id(), x: round2(n.x()), y: round2(n.y()), rotation: round2(n.rotation()) });
            }}
            onTransformEnd={onTransformEnd}
            boundBoxFunc={(oldBox, newBox) => (newBox.width < 4 || newBox.height < 4 ? oldBox : newBox)}
          />
        </Layer>
        <Layer listening={false}>
          <RemoteStrokes previews={previews} />
          <Line ref={liveLineRef} visible={false} lineCap="round" lineJoin="round" perfectDrawEnabled={false} />
          {draft?.type === 'rect' && <Rect {...draft} stroke={stroke} strokeWidth={strokeWidth} fill={fill !== 'transparent' ? fill : undefined} dash={[6, 4]} />}
          {draft?.type === 'ellipse' && (
            <Ellipse
              x={draft.x + draft.width / 2}
              y={draft.y + draft.height / 2}
              radiusX={draft.width / 2}
              radiusY={draft.height / 2}
              stroke={stroke}
              strokeWidth={strokeWidth}
              fill={fill !== 'transparent' ? fill : undefined}
              dash={[6, 4]}
            />
          )}
          <RemoteCursors previews={previews} scale={viewport.scale} />
        </Layer>
      </Stage>
      {editor && (
        <textarea
          className="text-editor"
          autoFocus
          aria-label="Text"
          value={editor.value}
          style={{
            left: editor.x * viewport.scale + viewport.x,
            top: editor.y * viewport.scale + viewport.y,
            fontSize: editor.fontSize * viewport.scale,
            color: stroke,
          }}
          onChange={(e) => setEditor({ ...editor, value: e.target.value })}
          onBlur={commitEditor}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              commitEditor();
            } else if (e.key === 'Escape') setEditor(null);
          }}
        />
      )}
      <div className="zoom-controls">
        <button type="button" onClick={() => setViewport((v) => ({ ...v, scale: Math.max(MIN_SCALE, v.scale / 1.2) }))} aria-label="Zoom out">
          −
        </button>
        <button type="button" onClick={() => setViewport({ x: 0, y: 0, scale: 1 })} aria-label="Reset zoom">
          {Math.round(viewport.scale * 100)}%
        </button>
        <button type="button" onClick={() => setViewport((v) => ({ ...v, scale: Math.min(MAX_SCALE, v.scale * 1.2) }))} aria-label="Zoom in">
          +
        </button>
      </div>
    </div>
  );
}

function RemoteStrokes({ previews }) {
  const strokes = usePreview(previews, (s) => s.strokes);
  if (!strokes) return null;
  return [...strokes.values()].map((s) => (
    <Line key={s.id} points={s.points} stroke={s.stroke} strokeWidth={s.strokeWidth} lineCap="round" lineJoin="round" opacity={0.75} perfectDrawEnabled={false} />
  ));
}

const CURSOR_PATH = 'M0 0 L0 16 L4.5 12 L7.5 19 L10 18 L7 11 L12.5 11 Z';
function RemoteCursors({ previews, scale }) {
  const cursors = usePreview(previews, (s) => s.cursors);
  if (!cursors) return null;
  return [...cursors.entries()].map(([userId, c]) => (
    <Group key={userId} x={c.x} y={c.y} scaleX={1 / scale} scaleY={1 / scale}>
      <Path data={CURSOR_PATH} fill={c.color} stroke="#ffffff" strokeWidth={1} />
      <Rect x={12} y={18} width={Math.max(30, (c.name?.length || 4) * 7 + 10)} height={18} cornerRadius={4} fill={c.color} />
      <Text x={17} y={21} text={c.name || 'guest'} fontSize={12} fill="#ffffff" fontFamily="Inter, Arial, sans-serif" />
    </Group>
  ));
}

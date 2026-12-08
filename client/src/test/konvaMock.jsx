// Lightweight stand-in for react-konva in jsdom (no <canvas> backend).
// Shapes render as <div>s carrying their props so tests can assert on what
// would be drawn; refs expose the small imperative surface CanvasBoard uses.
import { forwardRef, useImperativeHandle, useRef } from 'react';

export const pointer = { x: 100, y: 100 };

function nodeApi(props, state) {
  return {
    id: () => props.id,
    x: () => state.x ?? props.x ?? 0,
    y: () => state.y ?? props.y ?? 0,
    rotation: () => props.rotation || 0,
    scaleX: (v) => (v === undefined ? state.scaleX ?? 1 : (state.scaleX = v)),
    scaleY: (v) => (v === undefined ? state.scaleY ?? 1 : (state.scaleY = v)),
    position: (p) => (p ? Object.assign(state, p) : { x: state.x ?? props.x ?? 0, y: state.y ?? props.y ?? 0 }),
    points: (p) => (p ? (state.points = p) : state.points),
    stroke: () => {},
    strokeWidth: () => {},
    visible: (v) => (state.visible = v),
    getLayer: () => ({ batchDraw: () => {} }),
    getStage: () => null,
  };
}

const make = (type) =>
  forwardRef(function KonvaMock(props, ref) {
    const state = useRef({}).current;
    useImperativeHandle(ref, () => {
      const api = nodeApi(props, state);
      if (type === 'Stage') {
        api.getRelativePointerPosition = () => ({ ...pointer });
        api.getPointerPosition = () => ({ ...pointer });
        api.findOne = (sel) => (globalThis.__konvaNodes || {})[sel.slice(1)] || null;
      }
      if (type === 'Transformer') {
        state.nodes = state.nodes || [];
        api.nodes = (n) => (n ? (state.nodes = n) : state.nodes);
      }
      return api;
    });
    const { children, id, x, y, text, points, fill, stroke, listening, draggable } = props;
    if (type === 'Stage') globalThis.__stageProps = props;
    if (id && type !== 'Stage') {
      globalThis.__konvaNodes = globalThis.__konvaNodes || {};
      globalThis.__konvaNodes[id] = nodeApi(props, state);
    }
    const handlers = {};
    for (const [k, v] of Object.entries(props)) if (k.startsWith('on') && typeof v === 'function') handlers[k] = v;
    const target = { id: () => id, getStage: () => target.__stage, x: () => x, y: () => y };
    return (
      <div
        data-konva={type}
        data-id={id}
        data-x={x}
        data-y={y}
        data-fill={fill}
        data-stroke={stroke}
        data-points={points ? points.length : undefined}
        data-listening={listening === undefined ? undefined : String(listening)}
        data-draggable={draggable ? 'true' : undefined}
        onMouseDown={() => handlers.onMouseDown?.({ cancelBubble: false, target, evt: {} })}
        onDoubleClick={(e) => handlers.onDblClick?.({ target: { id: () => e.target.closest('[data-id]')?.dataset.id } })}
      >
        {text}
        {children}
      </div>
    );
  });

export const Stage = make('Stage');
export const Layer = make('Layer');
export const Line = make('Line');
export const Rect = make('Rect');
export const Ellipse = make('Ellipse');
export const Text = make('Text');
export const Group = make('Group');
export const Path = make('Path');
export const Transformer = make('Transformer');

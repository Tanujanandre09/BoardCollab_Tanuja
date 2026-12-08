import { memo } from 'react';
import { Line, Rect, Ellipse, Text } from 'react-konva';
import { usePreview } from '../lib/previewStore.js';

/**
 * One canvas element. Memoised on the element object: Immer only replaces the
 * objects an op touched, so a remote edit re-renders exactly one shape.
 * A remote user's in-flight drag is read from the preview store for this id
 * only, so it animates live without touching Redux.
 */
function ElementShape({ el, previews, interactive, draggable, onSelect, onErase, onDragMove, onDragEnd }) {
  const remoteDrag = usePreview(previews, (s) => s.drags.get(el.id));
  const props = remoteDrag ? { ...el, ...stripMeta(remoteDrag) } : el;

  const common = {
    id: el.id,
    name: 'element',
    x: props.x,
    y: props.y,
    rotation: props.rotation || 0,
    opacity: props.opacity ?? 1,
    listening: interactive,
    draggable,
    perfectDrawEnabled: false,
    shadowForStrokeEnabled: false,
    onMouseDown: (e) => {
      if (onErase) onErase(el.id);
      else if (onSelect) {
        e.cancelBubble = true;
        onSelect(el.id);
      }
    },
    onMouseEnter: (e) => {
      if (onErase && e.evt.buttons === 1) onErase(el.id);
    },
    onTap: () => (onErase ? onErase(el.id) : onSelect?.(el.id)),
    onDragMove: (e) => onDragMove?.(el.id, e.target),
    onDragEnd: (e) => onDragEnd?.(el.id, e.target),
  };
  const stroke = props.stroke || '#1e1e1e';
  const sw = props.strokeWidth ?? 2;
  const fill = props.fill && props.fill !== 'transparent' ? props.fill : undefined;
  // Invisible fill keeps the interior of unfilled shapes clickable/draggable.
  const hitFill = fill || 'rgba(0,0,0,0)';

  switch (el.type) {
    case 'stroke':
      return (
        <Line
          {...common}
          points={props.points}
          stroke={stroke}
          strokeWidth={sw}
          lineCap="round"
          lineJoin="round"
          hitStrokeWidth={Math.max(12, sw)}
        />
      );
    case 'rect':
      return <Rect {...common} width={props.width} height={props.height} stroke={stroke} strokeWidth={sw} fill={hitFill} />;
    case 'ellipse':
      return (
        <Ellipse
          {...common}
          // Konva ellipses are centre-anchored; we store the bounding box.
          offsetX={-props.width / 2}
          offsetY={-props.height / 2}
          radiusX={Math.abs(props.width / 2)}
          radiusY={Math.abs(props.height / 2)}
          stroke={stroke}
          strokeWidth={sw}
          fill={hitFill}
        />
      );
    case 'text':
      return (
        <Text
          {...common}
          text={props.text}
          fontSize={props.fontSize || 20}
          fontFamily="Inter, Arial, sans-serif"
          lineHeight={1.2}
          fill={fill || stroke}
          width={props.width || undefined}
        />
      );
    default:
      return null;
  }
}

function stripMeta(d) {
  const { id, userId, t, ...rest } = d;
  return rest;
}

export default memo(ElementShape);

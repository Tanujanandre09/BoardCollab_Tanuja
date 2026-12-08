// Canvas element model shared by client and server.
//
// Every element is a flat object. All shapes are positioned by their top-left
// corner (x, y) and rotate around that point (Konva's default), so the same
// numbers render identically in Konva, the SVG exporter and the PNG exporter.
//
//   stroke : freehand path, `points` = [x0, y0, x1, y1, ...] relative to (x, y)
//   rect   : width/height box
//   ellipse: inscribed in the width/height box
//   text   : `text` + `fontSize`, optional wrapping `width`

export const ELEMENT_TYPES = ['stroke', 'rect', 'ellipse', 'text'];

export const LIMITS = {
  MAX_ELEMENTS_PER_ROOM: 10_000,
  MAX_POINTS: 4_000, // numbers in a stroke's points array (2 per point)
  MAX_TEXT: 2_000,
  MAX_COORD: 1_000_000,
  MAX_SIZE: 100_000,
  MAX_STROKE_WIDTH: 200,
  MAX_FONT_SIZE: 400,
};

const HEX = /^#[0-9a-fA-F]{3,8}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isColor = (v) => v === 'transparent' || (typeof v === 'string' && HEX.test(v));
const inRange = (v, lo, hi) => isNum(v) && v >= lo && v <= hi;

// Per-property validators. Only these keys may ever be stored or updated.
export const PROP_VALIDATORS = {
  x: (v) => inRange(v, -LIMITS.MAX_COORD, LIMITS.MAX_COORD),
  y: (v) => inRange(v, -LIMITS.MAX_COORD, LIMITS.MAX_COORD),
  width: (v) => inRange(v, -LIMITS.MAX_SIZE, LIMITS.MAX_SIZE),
  height: (v) => inRange(v, -LIMITS.MAX_SIZE, LIMITS.MAX_SIZE),
  rotation: (v) => inRange(v, -3600, 3600),
  z: (v) => isNum(v),
  stroke: isColor,
  fill: isColor,
  strokeWidth: (v) => inRange(v, 0, LIMITS.MAX_STROKE_WIDTH),
  opacity: (v) => inRange(v, 0, 1),
  fontSize: (v) => inRange(v, 4, LIMITS.MAX_FONT_SIZE),
  text: (v) => typeof v === 'string' && v.length <= LIMITS.MAX_TEXT,
  points: (v) =>
    Array.isArray(v) &&
    v.length % 2 === 0 &&
    v.length <= LIMITS.MAX_POINTS &&
    v.every((n) => inRange(n, -LIMITS.MAX_COORD, LIMITS.MAX_COORD)),
};

// Keys that identify an element and never change after creation.
export const IMMUTABLE_KEYS = ['id', 'type', 'createdBy', 'createdAt'];
export const MUTABLE_KEYS = Object.keys(PROP_VALIDATORS);

export function isValidId(id) {
  return typeof id === 'string' && ID.test(id);
}

/** Validate a full element. Returns an error string or null. */
export function validateElement(el) {
  if (!el || typeof el !== 'object' || Array.isArray(el)) return 'element must be an object';
  if (!isValidId(el.id)) return 'invalid element id';
  if (!ELEMENT_TYPES.includes(el.type)) return `invalid element type "${el.type}"`;
  if (el.createdBy !== undefined && typeof el.createdBy !== 'string') return 'invalid createdBy';
  if (el.createdAt !== undefined && !isNum(el.createdAt)) return 'invalid createdAt';
  for (const [k, v] of Object.entries(el)) {
    if (IMMUTABLE_KEYS.includes(k)) continue;
    const check = PROP_VALIDATORS[k];
    if (!check) return `unknown property "${k}"`;
    if (!check(v)) return `invalid value for "${k}"`;
  }
  if (!isNum(el.x) || !isNum(el.y)) return 'x and y are required';
  if (el.type === 'stroke' && !Array.isArray(el.points)) return 'stroke requires points';
  if (el.type === 'text' && typeof el.text !== 'string') return 'text requires text';
  return null;
}

export function validateProp(key, value) {
  const check = PROP_VALIDATORS[key];
  if (!check) return `property "${key}" cannot be updated`;
  if (!check(value)) return `invalid value for "${key}"`;
  return null;
}

/** Axis-aligned bounding box in board coordinates (rotation-aware). */
export function getBounds(el) {
  let minX;
  let minY;
  let maxX;
  let maxY;
  if (el.type === 'stroke') {
    const pts = el.points || [];
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      if (pts[i] < minX) minX = pts[i];
      if (pts[i] > maxX) maxX = pts[i];
      if (pts[i + 1] < minY) minY = pts[i + 1];
      if (pts[i + 1] > maxY) maxY = pts[i + 1];
    }
    if (minX === Infinity) {
      minX = 0;
      minY = 0;
      maxX = 0;
      maxY = 0;
    }
  } else if (el.type === 'text') {
    const lines = String(el.text || '').split('\n');
    const fs = el.fontSize || 20;
    const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
    minX = 0;
    minY = 0;
    maxX = el.width || Math.max(fs, longest * fs * 0.6);
    maxY = lines.length * fs * 1.2;
  } else {
    minX = Math.min(0, el.width || 0);
    minY = Math.min(0, el.height || 0);
    maxX = Math.max(0, el.width || 0);
    maxY = Math.max(0, el.height || 0);
  }
  const pad = (el.strokeWidth || 0) / 2;
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;

  const rot = ((el.rotation || 0) * Math.PI) / 180;
  if (rot) {
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    const corners = [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ].map(([px, py]) => [px * cos - py * sin, px * sin + py * cos]);
    minX = Math.min(...corners.map((c) => c[0]));
    maxX = Math.max(...corners.map((c) => c[0]));
    minY = Math.min(...corners.map((c) => c[1]));
    maxY = Math.max(...corners.map((c) => c[1]));
  }
  return { minX: el.x + minX, minY: el.y + minY, maxX: el.x + maxX, maxY: el.y + maxY };
}

export function boundsOfAll(elements) {
  let b = null;
  for (const el of elements) {
    const e = getBounds(el);
    if (!b) b = { ...e };
    else {
      b.minX = Math.min(b.minX, e.minX);
      b.minY = Math.min(b.minY, e.minY);
      b.maxX = Math.max(b.maxX, e.maxX);
      b.maxY = Math.max(b.maxY, e.maxY);
    }
  }
  return b;
}

export const sortByZ = (a, b) => (a.z ?? 0) - (b.z ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// Operational Transformation core.
//
// The board document is a JSON object { elements: { [id]: element } } and
// every change is an ot-json0 operation restricted to two path shapes:
//
//   ['elements', id]       oi = element  -> add (or replace) an element
//   ['elements', id]       od = {...}    -> delete an element
//   ['elements', id, key]  od, oi = value -> replace one property
//
// Property updates are always *replaces* (od + oi). json0 models a bare `oi`
// on an existing key as an insert, and transforming two concurrent inserts
// can leave a dangling `od` that deletes the key. The `od` value itself is a
// placeholder (null): the server keeps authoritative values for undo.
//
// Restricting the shapes keeps ops tiny, lets us validate them strictly on
// the server, and lets us apply them to a flat id->element map (Redis hash,
// Redux slice, Mongo sub-docs) without materialising the whole JSON tree.
// Transformation itself is delegated to the battle-tested ot-json0 type.
//
// Conflict semantics that fall out of json0's transform:
//   * concurrent edits to different properties of one element both survive
//     (A moves a square while B recolours it);
//   * concurrent edits to the same property: the op the server sequences
//     later wins, deterministically, on every client (no rubber-banding:
//     the later writer never sees its own change reverted);
//   * an edit concurrent with a delete is dropped (delete wins);
//   * a delete/clear never removes elements that were added concurrently.

import json0pkg from 'ot-json0';
import { validateElement, validateProp, isValidId } from './elements.js';

const json0 = json0pkg.type;
export const ROOT = 'elements';

const clone = (v) => (v === undefined ? undefined : structuredCloneSafe(v));
function structuredCloneSafe(v) {
  if (v === null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v));
}

// ---------------------------------------------------------------- builders
export const ops = {
  add(element) {
    return [{ p: [ROOT, element.id], oi: clone(element) }];
  },
  remove(id) {
    // `od` is a placeholder: the server keeps the authoritative copy for undo.
    return [{ p: [ROOT, id], od: {} }];
  },
  update(id, props) {
    return Object.keys(props).map((k) => ({ p: [ROOT, id, k], od: null, oi: clone(props[k]) }));
  },
  removeMany(ids) {
    return ids.flatMap((id) => ops.remove(id));
  },
};

// ---------------------------------------------------------------- core OT
/** Transform `op` so it applies after `other`. side 'left' = op wins ties. */
export function transform(op, other, side) {
  if (!op.length || !other.length) return op.map((c) => ({ ...c }));
  return json0.transform(op, other, side);
}

/**
 * Transform op `a` against a sequence of already-applied ops.
 * Used by the server to rebase a client op onto everything committed since
 * the client's base revision.
 */
export function transformAgainst(op, applied, side = 'left') {
  let out = op;
  for (const other of applied) out = transform(out, other, side);
  return out;
}

/** Touched element ids, in order of first appearance. */
export function touchedIds(op) {
  const seen = new Set();
  for (const c of op) seen.add(c.p[1]);
  return [...seen];
}

/**
 * Apply an op to a flat id->element map, mutating it (works on plain
 * objects and Immer drafts). Components that target a missing element are
 * skipped, which can only happen for already-conflicting ops.
 */
export function applyOp(elements, op) {
  for (const c of op) {
    const id = c.p[1];
    if (c.p.length === 2) {
      if (c.oi !== undefined) elements[id] = clone(c.oi);
      else if (c.od !== undefined) delete elements[id];
    } else {
      const el = elements[id];
      if (!el) continue;
      const key = c.p[2];
      if (c.oi !== undefined) el[key] = clone(c.oi);
      else if (c.od !== undefined) delete el[key];
    }
  }
  return elements;
}

// ---------------------------------------------------------------- validation
/**
 * Strict validation of an incoming client op. Returns an error string or
 * null. Clients may only add/delete whole elements and set mutable props.
 */
export function validateOp(op, { maxComponents = 10_000 } = {}) {
  if (!Array.isArray(op)) return 'op must be an array';
  if (op.length === 0) return 'op is empty';
  if (op.length > maxComponents) return 'op too large';
  for (const c of op) {
    if (!c || typeof c !== 'object' || !Array.isArray(c.p)) return 'malformed component';
    const extra = Object.keys(c).filter((k) => !['p', 'oi', 'od'].includes(k));
    if (extra.length) return `unexpected component field "${extra[0]}"`;
    if (c.p[0] !== ROOT || !isValidId(c.p[1])) return 'invalid path';
    if (c.p.length === 2) {
      const hasOi = c.oi !== undefined;
      const hasOd = c.od !== undefined;
      if (hasOi === hasOd) return 'element component needs exactly one of oi/od';
      if (hasOi) {
        const err = validateElement(c.oi);
        if (err) return err;
        if (c.oi.id !== c.p[1]) return 'element id does not match path';
      }
    } else if (c.p.length === 3) {
      if (c.oi === undefined) return 'property component needs oi';
      const err = validateProp(c.p[2], c.oi);
      if (err) return err;
    } else return 'invalid path depth';
  }
  return null;
}

// ---------------------------------------------------------------- undo/redo
//
// Undo is *selective and per-user*: an entry only describes the changes made
// by its author's op, and when it is replayed every action is checked against
// the current document. Properties that someone else changed in the meantime
// are left alone, so undo never clobbers another user's newer work.

const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Build an undo entry for an op given the touched elements before and after
 * it was applied. `pre`/`post` map id -> element | undefined.
 */
export function buildUndoEntry(op, pre, post) {
  const actions = [];
  for (const id of touchedIds(op)) {
    const before = pre[id];
    const after = post[id];
    if (!before && after) actions.push({ kind: 'remove', id });
    else if (before && !after) actions.push({ kind: 'restore', id, element: clone(before) });
    else if (before && after) {
      const set = {};
      const expect = {};
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const k of keys) {
        if (!deepEqual(before[k], after[k])) {
          set[k] = clone(before[k]);
          expect[k] = clone(after[k]);
        }
      }
      if (Object.keys(set).length) actions.push({ kind: 'props', id, set, expect });
    }
  }
  return actions.length ? { actions } : null;
}

/**
 * Turn an undo entry into a concrete op against the current document.
 * Returns { op, skipped } where skipped counts actions dropped because the
 * element or property was changed by someone else in the meantime.
 */
export function undoEntryToOp(entry, current) {
  const op = [];
  let skipped = 0;
  for (const a of entry.actions) {
    const cur = current[a.id];
    if (a.kind === 'remove') {
      if (cur) op.push(...ops.remove(a.id));
      else skipped++;
    } else if (a.kind === 'restore') {
      if (!cur) op.push(...ops.add(a.element));
      else skipped++;
    } else if (a.kind === 'props') {
      if (!cur) {
        skipped++;
        continue;
      }
      for (const [k, oldVal] of Object.entries(a.set)) {
        if (!deepEqual(cur[k], a.expect[k])) {
          skipped++;
          continue;
        }
        // A property that did not exist before is removed again. Clients
        // can't send key deletions, but server-generated undo ops may.
        if (oldVal === undefined) op.push({ p: [ROOT, a.id, k], od: clone(cur[k]) });
        else op.push({ p: [ROOT, a.id, k], od: null, oi: clone(oldVal) });
      }
    }
  }
  return { op, skipped };
}

export { json0 };

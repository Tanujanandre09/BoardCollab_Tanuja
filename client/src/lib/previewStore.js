// Ephemeral collaboration state (remote cursors, in-progress strokes, drag
// previews). Deliberately NOT in Redux: it changes ~30 times a second and is
// never persisted. Components subscribe with useSyncExternalStore and pick
// only the slice they need, so a remote cursor moving doesn't re-render the
// canvas elements.

import { useSyncExternalStore } from 'react';

export function createPreviewStore({ staleMs = 5000 } = {}) {
  let state = { cursors: new Map(), strokes: new Map(), drags: new Map() };
  const listeners = new Set();
  const emit = () => listeners.forEach((l) => l());

  const api = {
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getState: () => state,

    /** Apply a batch of `previews` from the server. */
    applyBatch(batch, myUserId) {
      let cursors = state.cursors;
      let strokes = state.strokes;
      let drags = state.drags;
      const t = Date.now();
      for (const p of batch) {
        if (p.userId === myUserId) continue;
        if (p.kind === 'cursor') {
          if (cursors === state.cursors) cursors = new Map(cursors);
          cursors.set(p.userId, { x: p.x, y: p.y, name: p.name, color: p.color, t });
        } else if (p.kind === 'stroke') {
          if (strokes === state.strokes) strokes = new Map(strokes);
          const prev = strokes.get(p.id);
          strokes.set(p.id, {
            id: p.id,
            userId: p.userId,
            stroke: p.stroke,
            strokeWidth: p.strokeWidth,
            points: p.append && prev ? [...prev.points, ...p.points] : p.points,
            t,
          });
        } else if (p.kind === 'drag') {
          if (drags === state.drags) drags = new Map(drags);
          const { kind, userId, name, color, ...props } = p;
          drags.set(p.id, { ...props, userId, t });
        } else if (p.kind === 'end') {
          if (strokes.has(p.id)) {
            if (strokes === state.strokes) strokes = new Map(strokes);
            strokes.delete(p.id);
          }
          if (drags.has(p.id)) {
            if (drags === state.drags) drags = new Map(drags);
            drags.delete(p.id);
          }
        } else if (p.kind === 'leave') {
          if (cursors.has(p.userId)) {
            if (cursors === state.cursors) cursors = new Map(cursors);
            cursors.delete(p.userId);
          }
        }
      }
      if (cursors !== state.cursors || strokes !== state.strokes || drags !== state.drags) {
        state = { cursors, strokes, drags };
        emit();
      }
    },

    /** A committed op touched these ids: drop their temporary previews. */
    settle(ids) {
      let changed = false;
      const strokes = new Map(state.strokes);
      const drags = new Map(state.drags);
      for (const id of ids) {
        changed = strokes.delete(id) || changed;
        changed = drags.delete(id) || changed;
      }
      if (changed) {
        state = { ...state, strokes, drags };
        emit();
      }
    },

    /** Drop anything not refreshed recently (e.g. a user who vanished mid-drag). */
    prune(now = Date.now()) {
      const fresh = (m) => new Map([...m].filter(([, v]) => now - v.t < staleMs));
      const next = { cursors: fresh(state.cursors), strokes: fresh(state.strokes), drags: fresh(state.drags) };
      if (next.cursors.size !== state.cursors.size || next.strokes.size !== state.strokes.size || next.drags.size !== state.drags.size) {
        state = next;
        emit();
      }
    },

    clear() {
      state = { cursors: new Map(), strokes: new Map(), drags: new Map() };
      emit();
    },
  };
  return api;
}

export function usePreview(store, selector) {
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => (store ? selector(store.getState()) : undefined)
  );
}
const noopSubscribe = () => () => {};

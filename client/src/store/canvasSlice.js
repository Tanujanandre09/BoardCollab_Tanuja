// Canvas elements in Redux, normalised as { byId, order }.
//
// * Ops are applied to the Immer draft with the same `applyOp` the server
//   uses, so only touched elements get new object identities. Memoised
//   <ElementShape> components therefore re-render only when *their* element
//   changed, which is what keeps 5k-10k element boards responsive.
// * `order` is the z-ordered id list, maintained incrementally (binary insert)
//   instead of re-sorting the whole board on every op.

import { createSlice } from '@reduxjs/toolkit';
import { applyOp, touchedIds, sortByZ } from '@boardcollab/shared';

const cmp = (a, b) => sortByZ(a, b);

function insertSorted(order, byId, id) {
  const el = byId[id];
  let lo = 0;
  let hi = order.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmp(byId[order[mid]], el) < 0) lo = mid + 1;
    else hi = mid;
  }
  order.splice(lo, 0, id);
}

const initialState = { byId: {}, order: [], version: 0 };

const canvasSlice = createSlice({
  name: 'canvas',
  initialState,
  reducers: {
    resetElements(state, action) {
      const byId = action.payload || {};
      state.byId = byId;
      state.order = Object.values(byId).sort(cmp).map((e) => e.id);
      state.version += 1;
    },
    applyOps(state, action) {
      const op = action.payload;
      const ids = touchedIds(op);
      const zBefore = new Map(ids.map((id) => [id, state.byId[id]?.z]));
      const existed = new Set(ids.filter((id) => state.byId[id]));
      applyOp(state.byId, op);
      for (const id of ids) {
        const now = state.byId[id];
        const was = existed.has(id);
        if (was && now && now.z === zBefore.get(id)) continue; // order unaffected
        if (was) {
          const idx = state.order.indexOf(id);
          if (idx >= 0) state.order.splice(idx, 1);
        }
        if (now) insertSorted(state.order, state.byId, id);
      }
      state.version += 1;
    },
    clearLocal() {
      return initialState;
    },
  },
});

export const { resetElements, applyOps, clearLocal } = canvasSlice.actions;
export default canvasSlice.reducer;

export const selectElementCount = (s) => s.canvas.order.length;
export const selectMaxZ = (s) => {
  const { order, byId } = s.canvas;
  return order.length ? byId[order[order.length - 1]].z ?? 0 : 0;
};

import { createSlice } from '@reduxjs/toolkit';

export const TOOLS = ['select', 'pan', 'pen', 'rect', 'ellipse', 'text', 'eraser'];
export const PALETTE = ['#1e1e1e', '#e03131', '#f08c00', '#2f9e44', '#1971c2', '#9c36b5', '#ffffff'];

const initialState = {
  tool: 'pen',
  stroke: '#1e1e1e',
  fill: 'transparent',
  strokeWidth: 3,
  fontSize: 24,
  selectedId: null,
  connection: { status: 'connecting', latency: null, pending: 0, rev: 0 },
  users: [],
  me: null,
  room: null,
  toasts: [],
};

let toastId = 0;

const uiSlice = createSlice({
  name: 'ui',
  initialState,
  reducers: {
    setTool(state, { payload }) {
      if (TOOLS.includes(payload)) state.tool = payload;
      if (payload !== 'select') state.selectedId = null;
    },
    setStroke(state, { payload }) {
      state.stroke = payload;
    },
    setFill(state, { payload }) {
      state.fill = payload;
    },
    setStrokeWidth(state, { payload }) {
      state.strokeWidth = Math.max(1, Math.min(50, Number(payload) || 1));
    },
    setFontSize(state, { payload }) {
      state.fontSize = Math.max(8, Math.min(200, Number(payload) || 24));
    },
    select(state, { payload }) {
      state.selectedId = payload;
    },
    setConnection(state, { payload }) {
      state.connection = { ...state.connection, ...payload };
    },
    setUsers(state, { payload }) {
      state.users = payload;
    },
    setMe(state, { payload }) {
      state.me = payload;
    },
    setRoom(state, { payload }) {
      state.room = payload;
    },
    pushToast: {
      reducer(state, { payload }) {
        state.toasts.push(payload);
        if (state.toasts.length > 4) state.toasts.shift();
      },
      prepare(message, tone = 'info') {
        return { payload: { id: ++toastId, message, tone } };
      },
    },
    dismissToast(state, { payload }) {
      state.toasts = state.toasts.filter((t) => t.id !== payload);
    },
    resetBoardUi(state) {
      state.selectedId = null;
      state.users = [];
      state.room = null;
      state.connection = initialState.connection;
    },
  },
});

export const {
  setTool,
  setStroke,
  setFill,
  setStrokeWidth,
  setFontSize,
  select,
  setConnection,
  setUsers,
  setMe,
  setRoom,
  pushToast,
  dismissToast,
  resetBoardUi,
} = uiSlice.actions;
export default uiSlice.reducer;

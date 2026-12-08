import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { api } from '../lib/api.js';

const KEY = 'boardcollab.auth';

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : { token: null, user: null };
  } catch {
    return { token: null, user: null };
  }
}
function save(state) {
  try {
    if (state.token) localStorage.setItem(KEY, JSON.stringify({ token: state.token, user: state.user }));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable */
  }
}

export const login = createAsyncThunk('auth/login', async ({ email, password }) =>
  api('/auth/login', { method: 'POST', body: { email, password } })
);
export const register = createAsyncThunk('auth/register', async ({ name, email, password }) =>
  api('/auth/register', { method: 'POST', body: { name, email, password } })
);
export const logout = createAsyncThunk('auth/logout', async (_, { getState }) => {
  const { token } = getState().auth;
  if (token) await api('/auth/logout', { method: 'POST', token }).catch(() => {});
});

const authSlice = createSlice({
  name: 'auth',
  initialState: () => ({ ...load(), status: 'idle', error: null }),
  reducers: {
    sessionExpired(state) {
      state.token = null;
      state.user = null;
      state.error = 'Your session expired. Please sign in again.';
      save(state);
    },
  },
  extraReducers: (b) => {
    const pending = (state) => {
      state.status = 'loading';
      state.error = null;
    };
    const fulfilled = (state, { payload }) => {
      state.status = 'idle';
      state.token = payload.token;
      state.user = payload.user;
      save(state);
    };
    const rejected = (state, { error }) => {
      state.status = 'idle';
      state.error = error.message;
    };
    b.addCase(login.pending, pending).addCase(login.fulfilled, fulfilled).addCase(login.rejected, rejected);
    b.addCase(register.pending, pending).addCase(register.fulfilled, fulfilled).addCase(register.rejected, rejected);
    b.addCase(logout.fulfilled, (state) => {
      state.token = null;
      state.user = null;
      save(state);
    });
  },
});

export const { sessionExpired } = authSlice.actions;
export default authSlice.reducer;

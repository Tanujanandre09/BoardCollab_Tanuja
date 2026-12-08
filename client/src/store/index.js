import { configureStore } from '@reduxjs/toolkit';
import auth from './authSlice.js';
import canvas from './canvasSlice.js';
import ui from './uiSlice.js';

export function makeStore(preloadedState) {
  return configureStore({
    reducer: { auth, canvas, ui },
    preloadedState,
    middleware: (getDefault) =>
      getDefault({
        // the canvas slice is large; skip the dev-only deep checks on it
        immutableCheck: { ignoredPaths: ['canvas'] },
        serializableCheck: { ignoredPaths: ['canvas'] },
      }),
  });
}

export const store = makeStore();

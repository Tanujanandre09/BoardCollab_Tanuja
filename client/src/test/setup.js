import '@testing-library/jest-dom/vitest';
import { vi, afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

vi.mock('react-konva', () => import('./konvaMock.jsx'));

afterEach(() => {
  cleanup();
  globalThis.__konvaNodes = {};
  localStorage.clear();
});

if (!globalThis.requestAnimationFrame) globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

// jsdom has no canvas backend; make getContext return null quietly.
HTMLCanvasElement.prototype.getContext = () => null;

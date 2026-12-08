// Full-board export. The Konva stage only mounts visible shapes
// (virtualisation), so instead of stage.toDataURL() we render every element
// with the shared renderer, which the server's export endpoint also uses.
import { renderSvg, exportFrame, drawToContext } from '@boardcollab/shared';

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const safeName = (name) => (name || 'board').replace(/[^\w -]+/g, '').trim() || 'board';

export function exportSvg(elements, name) {
  const svg = renderSvg(Object.values(elements));
  download(new Blob([svg], { type: 'image/svg+xml' }), `${safeName(name)}.svg`);
  return svg;
}

export function exportPng(elements, name, { scale = 2 } = {}) {
  const list = Object.values(elements);
  const frame = exportFrame(list);
  const s = Math.min(scale, 8000 / frame.width, 8000 / frame.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(frame.width * s);
  canvas.height = Math.ceil(frame.height * s);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');
  drawToContext(ctx, list, { frame, scale: s });
  return new Promise((resolve) =>
    canvas.toBlob((blob) => {
      if (blob) download(blob, `${safeName(name)}.png`);
      resolve(blob);
    }, 'image/png')
  );
}

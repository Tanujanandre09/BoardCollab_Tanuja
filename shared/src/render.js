// Renderer-agnostic exporters used by the browser (full-board export, which
// the virtualised Konva stage can't do because it only mounts visible
// shapes) and by the server's POST /api/rooms/:id/export endpoint.

import { boundsOfAll, sortByZ } from './elements.js';

const escapeXml = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const n = (v) => Math.round(v * 100) / 100;

/** Compute the export frame for a set of elements. */
export function exportFrame(elements, padding = 20) {
  const b = boundsOfAll(elements) || { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  return {
    x: Math.floor(b.minX - padding),
    y: Math.floor(b.minY - padding),
    width: Math.max(1, Math.ceil(b.maxX - b.minX + padding * 2)),
    height: Math.max(1, Math.ceil(b.maxY - b.minY + padding * 2)),
  };
}

function svgElement(el) {
  const stroke = el.stroke || '#000000';
  const fill = el.fill || 'transparent';
  const sw = el.strokeWidth ?? 2;
  const opacity = el.opacity ?? 1;
  const tf = `translate(${n(el.x)} ${n(el.y)})${el.rotation ? ` rotate(${n(el.rotation)})` : ''}`;
  const common = `opacity="${opacity}" transform="${tf}"`;
  switch (el.type) {
    case 'stroke': {
      const pts = el.points || [];
      if (pts.length < 2) return '';
      let d = `M${n(pts[0])} ${n(pts[1])}`;
      for (let i = 2; i < pts.length; i += 2) d += ` L${n(pts[i])} ${n(pts[i + 1])}`;
      if (pts.length === 2) d += ` L${n(pts[0]) + 0.01} ${n(pts[1])}`;
      return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" ${common}/>`;
    }
    case 'rect':
      return `<rect x="${n(Math.min(0, el.width))}" y="${n(Math.min(0, el.height))}" width="${n(Math.abs(el.width))}" height="${n(Math.abs(el.height))}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" ${common}/>`;
    case 'ellipse':
      return `<ellipse cx="${n(el.width / 2)}" cy="${n(el.height / 2)}" rx="${n(Math.abs(el.width / 2))}" ry="${n(Math.abs(el.height / 2))}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" ${common}/>`;
    case 'text': {
      const fs = el.fontSize || 20;
      const lines = String(el.text || '').split('\n');
      const tspans = lines
        .map((l, i) => `<tspan x="0" y="${n(fs * (i * 1.2 + 0.9))}">${escapeXml(l)}</tspan>`)
        .join('');
      return `<text font-family="Inter, Arial, sans-serif" font-size="${fs}" fill="${el.fill && el.fill !== 'transparent' ? el.fill : stroke}" ${common}>${tspans}</text>`;
    }
    default:
      return '';
  }
}

/** Render elements to a standalone SVG string. */
export function renderSvg(elementList, { background = '#ffffff', padding = 20 } = {}) {
  const els = [...elementList].sort(sortByZ);
  const f = exportFrame(els, padding);
  const body = els.map(svgElement).join('\n  ');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${f.width}" height="${f.height}" viewBox="${f.x} ${f.y} ${f.width} ${f.height}">
  <rect x="${f.x}" y="${f.y}" width="${f.width}" height="${f.height}" fill="${background}"/>
  ${body}
</svg>`;
}

/**
 * Draw elements onto any CanvasRenderingContext2D (browser canvas or
 * node-canvas). The caller sizes the canvas to `exportFrame(...) * scale`.
 */
export function drawToContext(ctx, elementList, { frame, scale = 1, background = '#ffffff' } = {}) {
  const els = [...elementList].sort(sortByZ);
  const f = frame || exportFrame(els);
  ctx.save();
  ctx.scale(scale, scale);
  ctx.translate(-f.x, -f.y);
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(f.x, f.y, f.width, f.height);
  }
  for (const el of els) {
    ctx.save();
    ctx.globalAlpha = el.opacity ?? 1;
    ctx.translate(el.x, el.y);
    if (el.rotation) ctx.rotate((el.rotation * Math.PI) / 180);
    ctx.lineWidth = el.strokeWidth ?? 2;
    ctx.strokeStyle = el.stroke || '#000000';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const hasFill = el.fill && el.fill !== 'transparent';
    if (hasFill) ctx.fillStyle = el.fill;
    if (el.type === 'stroke') {
      const pts = el.points || [];
      ctx.beginPath();
      ctx.moveTo(pts[0] || 0, pts[1] || 0);
      for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
      if (pts.length === 2) ctx.lineTo(pts[0] + 0.01, pts[1]);
      ctx.stroke();
    } else if (el.type === 'rect') {
      if (hasFill) ctx.fillRect(0, 0, el.width, el.height);
      if (ctx.lineWidth > 0) ctx.strokeRect(0, 0, el.width, el.height);
    } else if (el.type === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(el.width / 2, el.height / 2, Math.abs(el.width / 2), Math.abs(el.height / 2), 0, 0, Math.PI * 2);
      if (hasFill) ctx.fill();
      if (ctx.lineWidth > 0) ctx.stroke();
    } else if (el.type === 'text') {
      const fs = el.fontSize || 20;
      ctx.font = `${fs}px Inter, Arial, sans-serif`;
      ctx.fillStyle = hasFill ? el.fill : el.stroke || '#000000';
      ctx.textBaseline = 'alphabetic';
      String(el.text || '')
        .split('\n')
        .forEach((line, i) => ctx.fillText(line, 0, fs * (i * 1.2 + 0.9)));
    }
    ctx.restore();
  }
  ctx.restore();
  return f;
}

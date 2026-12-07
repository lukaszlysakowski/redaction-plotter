/* Erase mode: drag a box and every shape with ink crossing it is removed.
   Uses the page's svgContent, shapeRanges, erasedShapes, eraseHistory and renderShapes(). */
(function () {
  'use strict';

  let on = false, start = null, box = null;
  const overlay = document.createElement('canvas');
  overlay.style.cssText = 'position:absolute;cursor:crosshair;touch-action:none;display:none';

  const makeButton = (label, title, fn) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.title = title;
    b.onclick = () => { fn(); b.blur(); };
    return b;
  };
  const toggleBtn  = makeButton('Erase', 'Drag a box to remove shapes (E)', () => setMode(!on));
  const undoBtn    = makeButton('Undo erase', 'Bring back the last box (Cmd+Z)', undo);
  const restoreBtn = makeButton('Restore all', 'Bring back every erased shape', restoreAll);
  document.querySelector('.controls button[onclick="regenerate()"]').after(toggleBtn, undoBtn, restoreBtn);

  function refresh() {
    toggleBtn.textContent = on ? 'Erase: on' : 'Erase';
    toggleBtn.classList.toggle('primary', on);
    undoBtn.disabled = restoreBtn.disabled = !eraseHistory.length;
    undoBtn.style.opacity = restoreBtn.style.opacity = eraseHistory.length ? '' : '0.4';
  }

  function setMode(next) {
    on = next;
    start = box = null;
    const container = document.getElementById('canvas-container');
    if (!overlay.isConnected) {
      container.style.position = 'relative';
      container.append(overlay);
    }
    overlay.style.display = on ? 'block' : 'none';
    if (on) fit();
    refresh();
  }

  // Match the overlay to the artwork canvas (its size changes with the paper format).
  function fit() {
    const art = document.querySelector('#canvas-container canvas');
    overlay.width = width;
    overlay.height = height;
    overlay.style.left = art.offsetLeft + 'px';
    overlay.style.top = art.offsetTop + 'px';
    overlay.style.width = art.offsetWidth + 'px';
    overlay.style.height = art.offsetHeight + 'px';
  }

  function toArt(e) {
    const r = overlay.getBoundingClientRect();
    return { x: (e.clientX - r.left) * overlay.width / r.width, y: (e.clientY - r.top) * overlay.height / r.height };
  }

  const inside = (x, y, b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;

  // Liang–Barsky: does any part of the segment lie in the box?
  function segmentHits(ax, ay, bx, by, b) {
    const dx = bx - ax, dy = by - ay;
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[-dx, ax - b.x0], [dx, b.x1 - ax], [-dy, ay - b.y0], [dy, b.y1 - ay]]) {
      if (p === 0) { if (q < 0) return false; continue; }
      const t = q / p;
      if (p < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t);
      if (t0 > t1) return false;
    }
    return true;
  }

  function itemHits(it, b) {
    if (it.type === 'line') return segmentHits(it.x1, it.y1, it.x2, it.y2, b);
    if (it.type === 'circle') return inside(it.cx, it.cy, b);
    return it.points.some((p, i) => {
      const q = it.points[(i + 1) % it.points.length];
      return segmentHits(p.x, p.y, q.x, q.y, b);
    });
  }

  function shapesIn(b) {
    const hit = [];
    shapeRanges.forEach(([from, to], shape) => {
      for (let i = from; i < to; i++) {
        if (itemHits(svgContent[i], b)) { hit.push(shape); return; }
      }
    });
    return hit;
  }

  function drawPreview() {
    const g = overlay.getContext('2d');
    g.clearRect(0, 0, overlay.width, overlay.height);
    if (!box) return;
    g.strokeStyle = g.fillStyle = '#e0301e';
    g.lineWidth = 2;
    for (const shape of shapesIn(box)) {
      const [from, to] = shapeRanges[shape];
      for (let i = from; i < to; i++) {
        const it = svgContent[i];
        g.beginPath();
        if (it.type === 'line') { g.moveTo(it.x1, it.y1); g.lineTo(it.x2, it.y2); g.stroke(); }
        else if (it.type === 'circle') { g.arc(it.cx, it.cy, Math.max(it.r, 1.5), 0, Math.PI * 2); g.fill(); }
        else { it.points.forEach((p, k) => k ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)); g.closePath(); g.stroke(); }
      }
    }
    g.setLineDash([10, 6]);
    g.strokeRect(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
    g.setLineDash([]);
  }

  function undo() {
    const last = eraseHistory.pop();
    if (!last) return;
    last.forEach(i => erasedShapes.delete(i));
    renderShapes();
    refresh();
  }

  function restoreAll() {
    erasedShapes.clear();
    eraseHistory.length = 0;
    renderShapes();
    refresh();
  }

  overlay.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    fit();
    start = toArt(e);
    box = null;
    overlay.setPointerCapture(e.pointerId);
  });

  overlay.addEventListener('pointermove', e => {
    if (!start) return;
    const p = toArt(e);
    box = { x0: Math.min(start.x, p.x), y0: Math.min(start.y, p.y), x1: Math.max(start.x, p.x), y1: Math.max(start.y, p.y) };
    drawPreview();
  });

  overlay.addEventListener('pointerup', () => {
    const b = box;
    start = box = null;
    drawPreview();
    if (!b || (b.x1 - b.x0 < 4 && b.y1 - b.y0 < 4)) return; // a click, not a drag
    const hit = shapesIn(b);
    if (!hit.length) return;
    hit.forEach(i => erasedShapes.add(i));
    eraseHistory.push(hit);
    renderShapes();
    refresh();
  });

  document.addEventListener('keydown', e => {
    if (e.target.matches?.('input, select, textarea')) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && (e.metaKey || e.ctrlKey) && !e.shiftKey && eraseHistory.length) { e.preventDefault(); undo(); }
    else if (e.metaKey || e.ctrlKey || e.altKey) return;
    else if (key === 'e') setMode(!on);
    else if (key === 'escape' && on) setMode(false);
  });

  // Regenerate drops the erasures; keep the buttons and preview in step.
  document.addEventListener('shapesgenerated', () => { start = box = null; drawPreview(); refresh(); });

  window.EraseMode = { active: () => on };
  refresh();
})();

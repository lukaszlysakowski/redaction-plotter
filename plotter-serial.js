/* Web Serial plotter driver — no local server required.
   Chrome/Edge only (Web Serial API). Supports:
     - iDraw A3 writing robot (DrawCore/GRBL 1.1h)  USB 1A86:8040
     - AxiDraw (EiBotBoard / EBB)                   USB 04D8:FD92

   Usage:
     <script src="plotter-serial.js"></script>
     <script>SerialPlot.open(svgString);</script>

   The panel UI mirrors plot-button.js but communicates directly over USB serial
   instead of HTTP to plot_server.py. No server needed. */

(function () {
  'use strict';

  // ── constants ────────────────────────────────────────────────────────────────

  const PAPERS = {
    'letter': { label: 'Letter (8.5×11")', w: 215.9,  h: 279.4  },
    '11x17':  { label: '11×17"',           w: 279.4,  h: 431.8  },
    '12x18':  { label: '12×18"',           w: 304.8,  h: 457.2  },
    'a4':     { label: 'A4',               w: 210,    h: 297    },
    'a3':     { label: 'A3',               w: 297,    h: 420    },
    '4x6':    { label: '4×6" card',        w: 101.6,  h: 152.4  },
    '5x7':    { label: '5×7" card',        w: 127,    h: 177.8  },
  };

  const MACHINES = {
    // iDraw axis mapping: page_x = machine −Y (420 mm), page_y = machine −X (297 mm)
    // So G-code X = −page_y, G-code Y = −page_x (swapped + negated)
    idraw:   { label: 'iDraw A3',  baud: 115200, protocol: 'grbl', axisSwap: true,  reach: [420, 297] },
    axidraw: { label: 'AxiDraw',   baud: 115200, protocol: 'ebb',  axisSwap: false, reach: [430, 297] },
  };

  // iDraw geometry (from drawcore.py + driver):
  //   home = top-left of landscape sheet; page X = machine −Y (420 mm), page Y = machine −X (297 mm)
  //   feeds: rapid 9000 mm/min, draw 2400 mm/min; pen Z: up 0.5 mm, down 5 mm
  const IDRAW = {
    penUp:    0.5,  // mm Z (absolute, relative to $SLP zero)
    penDown:  5.0,  // mm Z
    penFeed:  5000, // mm/min for Z moves (drawcore default)
    feedDraw: 2400, // mm/min
    feedRapid: 9000,
  };

  // AxiDraw/EBB geometry:
  //   2032 steps/inch = 80 steps/mm per axis; CoreXY: motor1 = X+Y, motor2 = X-Y
  const EBB = {
    stepsPerMm: 80,       // steps per mm on each axis
    // EBB servo: SC,4 = SP,0 (pen down), SC,5 = SP,1 (pen up)
    // Units: 7500 + (28000-7500) * pct/100  (EBB timer steps, ~1.2 μs each)
    // Matches axicli settings: pen_pos_up=60, pen_pos_down=0
    penUpSC:    7500,     // SC,5 value → SP,1 pen-up position
    penDownSC:  19800,    // SC,4 value → SP,0 pen-down position
    penServoRate: 350,    // SC,10 rate units per 24ms
    penUpDur:   900,      // ms sleep after SP lift (must exceed servo travel time)
    penDownDur: 900,      // ms sleep after SP lower
    speed:      20,       // % of max speed
    accel:      50,
  };

  const MARGIN_MM = 15;
  const DEFAULT_PAPER = 'a3';

  // ── state ────────────────────────────────────────────────────────────────────

  let panel = null;
  let port = null;
  let reader = null;
  let writer = null;
  let machine = 'idraw';
  let paper = DEFAULT_PAPER;
  let svgText = null;
  let getSVGFn = null;
  let paths = [];        // [{pts:[{x,y},...], color}]  — canvas units
  let transform = null;  // {ox, oy, scale, turned} — canvas→mm
  let state = 'disconnected'; // disconnected | idle | ready | plotting | paused | penchange | done | error
  let plotStartedAt = null;     // ms; set when a plot starts, cleared when it stops
  let notifyOn = (() => { try { return localStorage.getItem('serialplot-notify') === '1'; } catch (e) { return false; } })();
  let message = '';
  let stopRequested = false;
  let pauseRequested = false;
  let penChangeWaiting = false; // true while a plot waits for the next colour's pen
  let currentPathIdx = 0;
  let currentPtIdx = 0;
  let timer = null;
  let readBuffer = '';
  let ebbPos = { m1: 0, m2: 0 }; // AxiDraw motor steps from home
  let parked = false;            // paused plot has finished lifting the pen
  let manualJob = Promise.resolve(); // setup-button commands, one at a time
  let generation = 0;    // bumped by reset; a plot from an older generation may not send

  // ── CSS ─────────────────────────────────────────────────────────────────────

  const CSS = `
    #serialplot { position: fixed; top: 16px; right: 16px; width: 300px; max-height: calc(100vh - 32px);
      overflow-y: auto; z-index: 1000; box-sizing: border-box; padding: 14px;
      background: rgba(12,12,12,0.94); border: 1px solid #444; border-radius: 6px;
      font: 12px/1.5 monospace; color: #bbb; }
    #serialplot * { box-sizing: border-box; font: inherit; }
    #serialplot h3 { margin: 0; font-size: 13px; color: #eee; font-weight: normal; }
    #serialplot .row { display: flex; gap: 8px; align-items: center; margin-top: 10px; flex-wrap: wrap; }
    #serialplot .head { justify-content: space-between; margin-top: 0; }
    #serialplot label { color: #888; }
    #serialplot select { background: #1c1c1c; color: #ddd; border: 1px solid #555;
      border-radius: 4px; padding: 3px 6px; }
    #serialplot button { background: none; color: #bbb; border: 1px solid #555; border-radius: 4px;
      padding: 5px 10px; cursor: pointer; }
    #serialplot button:hover:not(:disabled) { border-color: #aaa; color: #eee; }
    #serialplot button:disabled { opacity: 0.35; cursor: default; }
    #serialplot button.go   { border-color: #4a4; color: #6c6; }
    #serialplot button.stop { border-color: #a44; color: #d66; }
    #serialplot .x  { border: none; padding: 0 4px; font-size: 16px; }
    #serialplot .msg { margin-top: 10px; color: #ddd; min-height: 18px; }
    #serialplot .msg.bad { color: #e77; }
    #serialplot .dot { width: 8px; height: 8px; border-radius: 50%; background: #a44; display: inline-block; }
    #serialplot .dot.on { background: #4a4; }
    #serialplot .sep { border-top: 1px solid #333; margin-top: 12px; padding-top: 2px; }
    #serialplot .prog { margin-top: 8px; height: 3px; background: #333; border-radius: 2px; }
    #serialplot .prog-bar { height: 100%; background: #4a4; border-radius: 2px; transition: width 0.3s; }`;

  // ── helpers ──────────────────────────────────────────────────────────────────

  function el(tag, props, children) {
    const node = Object.assign(document.createElement(tag), props || {});
    (children || []).forEach(c => node.append(c));
    return node;
  }

  function button(label, cls, fn, disabled) {
    const b = el('button', { textContent: label, className: cls || '', disabled: !!disabled });
    b.onclick = fn;
    return b;
  }

  function setState(s, msg) {
    const prev = state;
    state = s;
    message = msg || '';
    if (s === 'penchange' && plotStartedAt) notifyPenChange(msg);
    // A plot has stopped: finished, cancelled, failed, or the USB link dropped.
    // (Pause keeps it going; a reset is the user's own doing.)
    const running = ['plotting', 'paused', 'penchange'];
    if (plotStartedAt && running.includes(prev) && !running.includes(s)) {
      if (['done', 'ready', 'error', 'disconnected'].includes(s)) notifyStopped(s, message);
      plotStartedAt = null;
    }
    render();
  }

  // ── notification when a plot stops (Mac banner via the browser) ─────────────

  function fmtDuration(ms) {
    const t = Math.round(ms / 1000), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), sec = t % 60;
    return h ? `${h}h ${String(m).padStart(2, '0')}m` : m ? `${m}m ${String(sec).padStart(2, '0')}s` : `${sec}s`;
  }

  function notifyStopped(s, msg) {
    if (!notifyOn || !('Notification' in window) || Notification.permission !== 'granted') return;
    const took = fmtDuration(Date.now() - plotStartedAt);
    const label = (MACHINES[machine] || {}).label || 'Plotter';
    const title = s === 'done' ? 'Plot finished'
                : s === 'error' ? 'Plot stopped: error'
                : s === 'disconnected' ? 'Plot stopped: plotter disconnected'
                : 'Plot cancelled';
    const why = (s === 'error' || s === 'disconnected') && msg ? ' · ' + msg : '';
    const body = s === 'done' ? `${label} · ${took}` : `${label} · after ${took}${why}`;
    try {
      const n = new Notification(title, { body, tag: 'serialplot', requireInteraction: s !== 'done' });
      n.onclick = () => { window.focus(); n.close(); };
    } catch (e) { /* notifications unavailable here */ }
  }

  function notifyPenChange(msg) {
    if (!notifyOn || !('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const n = new Notification('Pen change', { body: String(msg).replace(/<[^>]+>/g, ''), tag: 'serialplot', requireInteraction: true });
      n.onclick = () => { window.focus(); n.close(); };
    } catch (e) { /* notifications unavailable here */ }
  }

  async function setNotify(on) {
    if (on) {
      if (!('Notification' in window)) { message = 'This browser cannot show notifications.'; on = false; }
      else if (Notification.permission !== 'granted') {
        const p = await Notification.requestPermission();
        if (p !== 'granted') { message = 'Notifications are blocked for this site in Chrome settings.'; on = false; }
      }
    }
    notifyOn = on;
    try { localStorage.setItem('serialplot-notify', on ? '1' : '0'); } catch (e) { /* private mode */ }
    render();
  }

  // ── SVG parsing ──────────────────────────────────────────────────────────────

  // Parse SVG (the optimized export from buildOptimizedSVG) into {color, pts[]} path lists.
  // Handles <polyline>, <polygon>, <path d="M…L…">.
  function parseSVG(svgStr) {
    const doc = new DOMParser().parseFromString(svgStr, 'image/svg+xml');
    const result = [];

    // Walk groups (each is one color layer)
    const groups = doc.querySelectorAll('g[stroke]');
    console.log('[SerialPlot] SVG layers:', [...groups].map(g => g.getAttribute('stroke')));
    for (const g of groups) {
      const color = g.getAttribute('stroke');
      const groupPaths = [];

      for (const el of g.children) {
        const tag = el.tagName.toLowerCase();
        let pts = null;

        if (tag === 'polyline' || tag === 'polygon') {
          pts = el.getAttribute('points').trim().split(/[\s,]+/).reduce((acc, v, i, a) => {
            if (i % 2 === 0) acc.push({ x: parseFloat(v), y: parseFloat(a[i+1]) });
            return acc;
          }, []);
          if (tag === 'polygon' && pts.length) pts.push({ ...pts[0] }); // close
        } else if (tag === 'path') {
          pts = pathDToPts(el.getAttribute('d') || '');
        } else if (tag === 'circle') {
          pts = circlePts(+el.getAttribute('cx'), +el.getAttribute('cy'), +el.getAttribute('r'));
        }

        if (pts && pts.length) groupPaths.push({ color, pts });
      }
      result.push(...groupPaths);
    }
    return result;
  }

  // A circle as a closed ring. Stipple dots (radius under ~2 canvas px, about the
  // width of the pen) become a single point: the pen just touches down there.
  function circlePts(cx, cy, r) {
    if (!isFinite(cx) || !isFinite(cy)) return null;
    if (!(r >= 2)) return [{ x: cx, y: cy }];
    const n = Math.max(12, Math.min(72, Math.ceil(2 * Math.PI * r / 2)));
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const a = 2 * Math.PI * i / n;
      pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    }
    return pts;
  }

  // ── colour passes (one pen each) ─────────────────────────────────────────────

  const PEN_NAMES = {
    '#000': 'black', '#000000': 'black', '#0a0a0a': 'black', '#111': 'black', '#111111': 'black',
    '#333': 'dark grey', '#333333': 'dark grey', '#666': 'grey', '#666666': 'grey',
    '#a93b2a': 'red', '#3d4460': 'blue', '#d4e9f9': 'light blue',
    '#fff': 'white', '#ffffff': 'white', '#efefef': 'white',
    '#aaaaaa': 'title',
  };
  function penName(color) {
    const c = String(color || '').toLowerCase();
    return PEN_NAMES[c] || c || 'next';
  }
  // The colour groups in the order they plot, read from the SVG text (cached).
  let _passCache = { svg: null, list: [] };
  function passList() {
    if (_passCache.svg !== svgText) {
      const list = [];
      for (const m of (svgText || '').matchAll(/<g\b[^>]*\bstroke="([^"]+)"/g)) if (!list.includes(m[1])) list.push(m[1]);
      _passCache = { svg: svgText, list };
    }
    return _passCache.list;
  }
  function passLabel(color) {
    const n = penName(color);
    return n === 'title' ? 'the title' : n;
  }
  function penChangeMessage(prev, next) {
    const pen = penName(next) === 'title' ? 'the pen for the title' : `the ${penName(next)} pen`;
    return `${passLabel(prev)[0].toUpperCase() + passLabel(prev).slice(1)} done. Put in ${pen}, then click Continue.`;
  }

  function pathDToPts(d) {
    const pts = [];
    let cur = [0, 0];
    const re = /([MLC])([^MLC]*)/gi;
    let m;
    while ((m = re.exec(d)) !== null) {
      const cmd = m[1].toUpperCase();
      const nums = (m[2].match(/-?[\d.]+(?:e-?\d+)?/gi) || []).map(Number);
      if (cmd === 'M' || cmd === 'L') {
        for (let i = 0; i + 1 < nums.length; i += 2) {
          cur = [nums[i], nums[i+1]];
          if (cmd === 'M' && i === 0 && pts.length) { /* pen-up move: start new polyline */ }
          pts.push({ x: cur[0], y: cur[1] });
        }
      }
    }
    return pts;
  }

  // ── coordinate transform ─────────────────────────────────────────────────────

  // Compute the canvas→paper-mm transform that fits the canvas bounding box to
  // the paper with MARGIN_MM margin. Mirrors axiplot.fit_transform logic.
  // Plotters are landscape machines, so we always use max(w,h) as page width
  // (the long axis = page_x) and min(w,h) as page height (the short axis = page_y).
  // This causes a portrait canvas to be rotated 90° to fill the landscape bed.
  function computeTransform(canvasW, canvasH, paperKey) {
    const p = PAPERS[paperKey] || PAPERS[DEFAULT_PAPER];
    const pw = Math.max(p.w, p.h) - 2 * MARGIN_MM;
    const ph = Math.min(p.w, p.h) - 2 * MARGIN_MM;

    // Try upright
    const su = Math.min(pw / canvasW, ph / canvasH);
    // Try turned 90°
    const st = Math.min(ph / canvasW, pw / canvasH);

    const turned = st > su;
    const scale = turned ? st : su;

    // Centre on paper (including margin)
    const fitW = canvasW * scale;
    const fitH = canvasH * scale;

    if (turned) {
      // Piece is rotated −90° on the sheet: canvas (x,y) → paper (mm):
      //   px = margin + (pw - fitH)/2 + (canvasH - y)*scale   canvas_y → long axis (pw)
      //   py = margin + (ph - fitW)/2 + x*scale               canvas_x → short axis (ph)
      return {
        turned, scale,
        ox: MARGIN_MM + (pw - fitH) / 2,
        oy: MARGIN_MM + (ph - fitW) / 2,
        canvasH,
      };
    } else {
      return {
        turned, scale,
        ox: MARGIN_MM + (pw - fitW) / 2,
        oy: MARGIN_MM + (ph - fitH) / 2,
      };
    }
  }

  // Actual size: the SVG's own millimetres, from the sheet's top-left corner (no margin, not turned).
  let actualSize = false;
  const REACH_SAFETY_MM = 2;

  function svgMmWidth() {
    const root = (svgText || '').match(/<svg\b[^>]*>/);
    const m = root && root[0].match(/\bwidth\s*=\s*["']\s*([\d.]+)\s*mm/);
    return m ? parseFloat(m[1]) : null;
  }

  function plotTransform() {
    if (!actualSize) return computeTransform(svgW(), svgH(), paper);
    const wmm = svgMmWidth();
    if (!wmm) throw new Error('Actual size needs an SVG whose width is given in mm.');
    return { turned: false, scale: wmm / svgW(), ox: 0, oy: 0, actual: true };
  }

  // Refuse before any movement if the drawing leaves the paper or the plotter's reach.
  function checkFits(tf) {
    if (!tf.actual) return;
    const p = PAPERS[paper] || PAPERS[DEFAULT_PAPER];
    const pw = Math.max(p.w, p.h), ph = Math.min(p.w, p.h);
    const r = MACHINES[machine].reach;
    let mx = 0, my = 0;
    for (const path of paths) for (const pt of path.pts) {
      const q = canvasToMm(pt, tf, false);
      if (q.x < -0.05 || q.y < -0.05) throw new Error('Part of the drawing lies off the paper.');
      mx = Math.max(mx, q.x); my = Math.max(my, q.y);
    }
    if (mx > pw + 0.05 || my > ph + 0.05) throw new Error(`The drawing (${mx.toFixed(1)} × ${my.toFixed(1)} mm) is larger than the paper.`);
    if (mx > r[0] - REACH_SAFETY_MM || my > r[1] - REACH_SAFETY_MM)
      throw new Error(`The drawing reaches ${mx.toFixed(1)} × ${my.toFixed(1)} mm; the ${MACHINES[machine].label} reaches ${r[0] - REACH_SAFETY_MM} × ${r[1] - REACH_SAFETY_MM} mm.`);
  }

  // titleMode: for '#aaaaaa' title paths, anchor to paper bottom margin (MARGIN_MM)
  // instead of tf.ox (composition edge), so slider value 1 lands near the paper's
  // physical bottom edge regardless of how much margin the composition leaves.
  function canvasToMm(pt, tf, titleMode) {
    if (tf.turned) {
      return {
        x: titleMode ? (tf.canvasH - pt.y) * tf.scale + 2.75 : tf.ox + (tf.canvasH - pt.y) * tf.scale,
        y: tf.oy + pt.x * tf.scale,
      };
    }
    return {
      x: tf.ox + pt.x * tf.scale,
      y: (titleMode && !tf.actual ? MARGIN_MM : tf.oy) + pt.y * tf.scale,
    };
  }

  // ── serial I/O ───────────────────────────────────────────────────────────────

  async function connect() {
    try {
      port = await navigator.serial.requestPort();
      const cfg = MACHINES[machine];
      await openPort();
      ebbPos = { m1: 0, m2: 0 };
      // Wake GRBL / check EBB — do NOT send $SLP here; it zeros position,
      // so it must only be sent once the carriage is physically at home.
      if (cfg.protocol === 'grbl') {
        await send('\r\n\r\n');      // soft-reset (clears alarm, no motion)
        await sleep(500);
      } else {
        await send('v\r');           // EBB version query
      }
      setState('idle', 'Move carriage to home corner (top-left), then click Start plot.');
    } catch (e) {
      setState('error', e.message === 'No port selected.' ? 'No port selected.' : `Connect failed: ${e.message}`);
    }
  }

  async function openPort() {
    await port.open({ baudRate: MACHINES[machine].baud });
    writer = port.writable.getWriter();
    reader = port.readable.getReader();
    readBuffer = '';
    startReading();
  }

  async function closePort() {
    try {
      if (reader) { await reader.cancel(); reader.releaseLock(); reader = null; }
      if (writer) { writer.releaseLock(); writer = null; }
      await port.close();
    } catch (_) {}
  }

  async function disconnect() {
    stopRequested = true;
    if (port) { await closePort(); port = null; }
    setState('disconnected', 'Disconnected.');
  }

  // Throw away everything still queued (in the plotter and in this page) and reconnect.
  async function resetPlotter() {
    generation++;
    stopRequested = true;
    pauseRequested = false;
    _responseResolve = null;
    const grbl = MACHINES[machine].protocol === 'grbl';
    setState('resetting', 'Resetting…');
    try {
      if (grbl) {
        await send('!');       // feed hold first, so the reset keeps the pen height
        await sleep(500);
        await send('\x18');    // soft reset empties the motion queue
      } else {
        await send('ES\r');    // emergency stop empties the motion queue
      }
      await sleep(1000);
      await closePort();
      await openPort();
      await sleep(500);
      if (grbl) {
        for (const line of ['$X', 'G21', 'G90', gPenUp().trim(), '$SLP']) {
          await send(line + '\n');
          await sleep(300);
        }
      } else {
        await configureEBBServo();
        await sendEBB(`SP,1,${EBB.penUpDur}\r`);
        await sleep(EBB.penUpDur);
        await sendEBB('EM,0,0\r');
      }
      paths = [];
      currentPathIdx = 0;
      ebbPos = { m1: 0, m2: 0 };
      const fresh = sketchSVG();
      if (fresh) svgText = fresh;
      setState('ready', 'Cleared. Move carriage to home corner, then click Start plot.');
    } catch (e) {
      await closePort();
      port = null;
      setState('disconnected', `Reset failed (${e.message}). Click Connect USB.`);
    }
  }

  // The current drawing, read from the page. plotSVG() comes first: pages with more than one view
  // (the two sides of a postcard, the inside and outside of Ember Days) give the one on screen
  // there, where a bare buildSVG() would always give the same side.
  function sketchSVG() {
    const get = getSVGFn || window.plotSVG || window.buildOptimizedSVG || window.buildSVG;
    return get ? get() : null;
  }

  async function send(text) {
    if (!writer) return;
    await writer.write(new TextEncoder().encode(text));
  }

  function startReading() {
    (async () => {
      const dec = new TextDecoder();
      try {
        while (reader) {
          const { value, done } = await reader.read();
          if (done) break;
          readBuffer += dec.decode(value);
          processBuffer();
        }
      } catch (_) {}
    })();
  }

  function processBuffer() {
    // Responses are line-terminated; we just log them for now.
    // The plotting loop uses a command-per-ack model (see plotGRBL).
    let nl;
    while ((nl = readBuffer.indexOf('\n')) !== -1) {
      const line = readBuffer.slice(0, nl).trim();
      readBuffer = readBuffer.slice(nl + 1);
      if (line) onResponse(line);
    }
  }

  let _responseResolve = null;
  function onResponse(line) {
    // GRBL can emit [MSG:...] info lines before the actual ok/error response.
    // Skip them so they don't consume a pending waitForResponse slot.
    if (line.startsWith('[') || line.startsWith('<') || line === '') return;
    if (_responseResolve) {
      const r = _responseResolve;
      _responseResolve = null;
      r(line);
    }
  }

  function waitForResponse(timeout = 10000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { _responseResolve = null; reject(new Error('Serial timeout')); }, timeout);
      _responseResolve = line => { clearTimeout(t); resolve(line); };
    });
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // Between colour groups: lift the pen, stop where the carriage is, and wait for
  // the pen to be changed. Continue or Cancel ends the wait; so does a reset.
  async function waitPenChange(prevColor, nextColor, liftPen) {
    await liftPen();
    parked = true;
    penChangeWaiting = true;
    setState('penchange', penChangeMessage(prevColor, nextColor));
    while (penChangeWaiting && !stopRequested) await sleep(200);
    penChangeWaiting = false;
    parked = false;
    await manualJob;
    if (!stopRequested) setState('plotting', `Plotting ${passLabel(nextColor)}…`);
  }

  // ── GRBL plotting (iDraw) ────────────────────────────────────────────────────

  async function plotGRBL() {
    const tf = plotTransform();
    checkFits(tf);
    setState('plotting', 'Plotting…');
    stopRequested = false;
    pauseRequested = false;
    const job = generation;
    const tx = cmd => sendGRBL(cmd, job);

    // Mirror drawcore.py's fresh-plot sequence exactly:
    //   1. G21 G90 + pen UP first (so $SLP zeroes Z at the raised height)
    //   2. $SLP after pen is raised (wakes motors, zeroes all axes to 0,0,0)
    //   3. Absolute negative coordinates: G-code X = −page_y, G-code Y = −page_x
    await tx('G21\nG90\n');
    await tx(gPenUp());
    await tx('$SLP\n');
    await sleep(300); // give firmware time to settle after $SLP

    let here = { x: 0, y: 0 }; // last commanded position, page mm
    parked = false;

    // Lift the pen and wait; on resume, go back to where the plot stopped.
    async function holdIfPaused(penWasDown) {
      if (!pauseRequested || stopRequested) return;
      await tx(gPenUp());
      parked = true;
      setState('paused', 'Paused. Pen is up.');
      while (pauseRequested && !stopRequested) await sleep(200);
      parked = false;
      await manualJob;
      if (stopRequested) return;
      await tx(gPenUp());
      await tx(gRapid(here.x, here.y));
      if (penWasDown) await tx(gPenDown());
    }

    let total = paths.length, done = 0;

    for (let pi = 0; pi < paths.length; pi++) {
      await holdIfPaused(false);
      if (stopRequested) break;

      const path = paths[pi];
      if (!path.pts.length) continue;
      if (pi > 0 && path.color !== paths[pi - 1].color) {
        await waitPenChange(paths[pi - 1].color, path.color, () => tx(gPenUp()));
        if (stopRequested) break;
      }
      const isTitle = path.color === '#aaaaaa';

      const first = canvasToMm(path.pts[0], tf, isTitle);
      await tx(gPenUp());
      await tx(gRapid(first.x, first.y));
      here = first;
      await tx(gPenDown());

      for (let i = 1; i < path.pts.length; i++) {
        await holdIfPaused(true);
        if (stopRequested) break;
        const pt = canvasToMm(path.pts[i], tf, isTitle);
        await tx(gFeed(pt.x, pt.y));
        here = pt;
      }

      done++;
      currentPathIdx = pi;
      message = (passList().length > 1 ? passLabel(path.color) + ' · ' : '') + `path ${done}/${total}`;
      render();
    }

    await tx(gPenUp());
    await tx(gRapid(0, 0)); // absolute 0,0 = home (where $SLP zeroed)
    await tx('M5\n');

    setState(stopRequested ? 'ready' : 'done', stopRequested ? 'Cancelled.' : 'Plot finished.');
  }

  async function sendGRBL(cmd, job = generation) {
    for (const line of cmd.split('\n').filter(l => l.trim())) {
      if (job !== generation) throw new Error('Reset');
      await send(line + '\n');
      const resp = await waitForResponse(15000);
      if (resp.toLowerCase().startsWith('error')) throw new Error(`GRBL: ${resp}`);
    }
  }

  // All G-code uses G1 (like drawcore.py) — speed difference is in F value only.
  // iDraw axis mapping (absolute coords): G-code X = −page_y, G-code Y = −page_x
  function gPenUp()   { return `G1 Z${IDRAW.penUp} F${IDRAW.penFeed}\n`; }
  function gPenDown() { return `G1 Z${IDRAW.penDown} F${IDRAW.penFeed}\n`; }
  function gRapid(px, py) {
    if (MACHINES[machine].axisSwap)
      return `G1 X${(-py).toFixed(3)} Y${(-px).toFixed(3)} F${IDRAW.feedRapid}\n`;
    return `G1 X${px.toFixed(3)} Y${py.toFixed(3)} F${IDRAW.feedRapid}\n`;
  }
  function gFeed(px, py) {
    if (MACHINES[machine].axisSwap)
      return `G1 X${(-py).toFixed(3)} Y${(-px).toFixed(3)} F${IDRAW.feedDraw}\n`;
    return `G1 X${px.toFixed(3)} Y${py.toFixed(3)} F${IDRAW.feedDraw}\n`;
  }

  // ── EBB plotting (AxiDraw) ───────────────────────────────────────────────────

  async function plotEBB() {
    // EBB (AxiDraw) plotting: convert mm positions to CoreXY stepper steps
    // Motor1 = X+Y, Motor2 = X-Y (in steps)
    const tf = plotTransform();
    checkFits(tf);
    setState('plotting', 'Plotting…');
    stopRequested = false;
    const job = generation;
    const tx = cmd => sendEBB(cmd, job);

    ebbPos = { m1: 0, m2: 0 }; // the carriage starts at home
    parked = false;

    // Configure servo positions, enable motors, pen up
    await configureEBBServo(job);
    await tx('EM,1,1\r');
    await tx(`SP,1,${EBB.penUpDur}\r`);
    await sleep(EBB.penUpDur);

    const moveTo = (mmX, mmY) => {
      const spm = EBB.stepsPerMm;
      return ebbMoveSteps(Math.round((mmX + mmY) * spm), Math.round((mmX - mmY) * spm), job);
    };

    // Lift the pen and wait; on resume, go back to where the plot stopped.
    async function holdIfPaused(penWasDown) {
      if (!pauseRequested || stopRequested) return;
      const here = { ...ebbPos };
      await tx(`SP,1,${EBB.penUpDur}\r`);
      await sleep(EBB.penUpDur);
      parked = true;
      setState('paused', 'Paused. Pen is up.');
      while (pauseRequested && !stopRequested) await sleep(200);
      parked = false;
      await manualJob;
      if (stopRequested) return;
      await tx(`SP,1,${EBB.penUpDur}\r`);
      await sleep(EBB.penUpDur);
      await ebbMoveSteps(here.m1, here.m2, job);
      if (penWasDown) {
        await tx(`SP,0,${EBB.penDownDur}\r`);
        await sleep(EBB.penDownDur);
      }
    }

    let total = paths.length, done = 0;

    for (let pi = 0; pi < paths.length; pi++) {
      await holdIfPaused(false);
      if (stopRequested) break;
      const path = paths[pi];
      if (!path.pts.length) continue;
      if (pi > 0 && path.color !== paths[pi - 1].color) {
        await waitPenChange(paths[pi - 1].color, path.color, async () => {
          await tx(`SP,1,${EBB.penUpDur}\r`);
          await sleep(EBB.penUpDur);
        });
        if (stopRequested) break;
      }
      const isTitle = path.color === '#aaaaaa';
      const first = canvasToMm(path.pts[0], tf, isTitle);
      await tx(`SP,1,${EBB.penUpDur}\r`); // pen up
      await sleep(EBB.penUpDur);
      await moveTo(first.x, first.y);
      await tx(`SP,0,${EBB.penDownDur}\r`); // pen down
      await sleep(EBB.penDownDur);
      for (let i = 1; i < path.pts.length; i++) {
        await holdIfPaused(true);
        if (stopRequested) break;
        const pt = canvasToMm(path.pts[i], tf, isTitle);
        await moveTo(pt.x, pt.y);
      }
      done++;
      message = (passList().length > 1 ? passLabel(path.color) + ' · ' : '') + `path ${done}/${total}`;
      render();
    }

    await tx(`SP,1,${EBB.penUpDur}\r`);
    await sleep(EBB.penUpDur);
    await moveTo(0, 0);
    await tx('EM,0,0\r'); // motors off

    setState(stopRequested ? 'ready' : 'done', stopRequested ? 'Cancelled.' : 'Plot finished.');
  }

  async function ebbMoveSteps(m1, m2, job = generation) {
    const d1 = m1 - ebbPos.m1, d2 = m2 - ebbPos.m2;
    if (d1 === 0 && d2 === 0) return;
    const maxStepsPerSec = EBB.speed / 100 * 25000;
    const ms = Math.max(1, Math.round(Math.max(Math.abs(d1), Math.abs(d2)) / maxStepsPerSec * 1000));
    await sendEBB(`SM,${ms},${d1},${d2}\r`, job);
    ebbPos = { m1, m2 };
  }

  async function configureEBBServo(job = generation) {
    await sendEBB(`SC,4,${EBB.penDownSC}\r`, job);  // pen-down servo position
    await sendEBB(`SC,5,${EBB.penUpSC}\r`, job);    // pen-up servo position
    await sendEBB(`SC,10,${EBB.penServoRate}\r`, job); // servo rate (0=instant)
  }

  async function sendEBB(cmd, job = generation) {
    if (job !== generation) throw new Error('Reset');
    await send(cmd);
    await waitForResponse(10000);
  }

  // ── canvas dimensions from SVG ───────────────────────────────────────────────

  function svgW() {
    if (!svgText) return 1340;
    const m = svgText.match(/viewBox="0 0 ([\d.]+)/);
    return m ? parseFloat(m[1]) : 1340;
  }

  function svgH() {
    if (!svgText) return 2071;
    const m = svgText.match(/viewBox="0 0 [\d.]+ ([\d.]+)/);
    return m ? parseFloat(m[1]) : 2071;
  }

  // ── UI ───────────────────────────────────────────────────────────────────────

  function render() {
    if (!panel) return;
    const body = panel.querySelector('.body');
    body.replaceChildren();

    const connected = !!port;
    const active = state === 'plotting' || state === 'resetting';
    panel.querySelector('.dot').className = 'dot' + (connected ? ' on' : '');

    // Machine selector
    const machSel = el('select', { disabled: active || connected });
    Object.entries(MACHINES).forEach(([id, m]) => {
      machSel.append(el('option', { value: id, textContent: m.label, selected: id === machine }));
    });
    machSel.onchange = () => { machine = machSel.value; };
    body.append(el('div', { className: 'row' }, [el('label', { textContent: 'Plotter' }), machSel]));

    // Paper selector
    const papSel = el('select', { disabled: active || state === 'penchange' });
    Object.entries(PAPERS).forEach(([id, p]) => {
      papSel.append(el('option', { value: id, textContent: p.label, selected: id === paper }));
    });
    papSel.onchange = () => { paper = papSel.value; };
    body.append(el('div', { className: 'row' }, [el('label', { textContent: 'Paper' }), papSel]));
    if (actualSize) body.append(el('div', { className: 'row', style: 'color:#c8a470' },
      [el('span', { textContent: "Actual size: 1:1 from the sheet's top-left corner." })]));

    // Title font, when the page offers a choice (window.PlotTitleFont)
    const tf = window.PlotTitleFont;
    if (tf && tf.fonts && tf.fonts.length > 1) {
      const fSel = el('select', { disabled: active || state === 'paused' || state === 'penchange' });
      const cur = tf.current();
      tf.fonts.forEach(f => fSel.append(el('option', { value: f.id, textContent: f.label, selected: f.id === cur })));
      fSel.onchange = async () => {
        const label = fSel.options[fSel.selectedIndex].textContent;
        try {
          const svg = await tf.set(fSel.value);
          if (svg) svgText = svg;
          message = 'Title font: ' + label + '.';
        } catch (e) {
          message = 'Font not changed: ' + e.message;
        }
        render();
      };
      body.append(el('div', { className: 'row' }, [el('label', { textContent: 'Title font' }), fSel]));
    }

    // Connection
    if (!connected) {
      body.append(el('div', { className: 'row' }, [
        button('Connect USB', 'go', connect),
      ]));
    } else {
      body.append(el('div', { className: 'row' }, [
        button('Disconnect', '', disconnect, active || state === 'penchange'),
        button('Reset & clear', 'stop', resetPlotter, state === 'resetting'),
      ]));
    }

    // Colour passes: one pen each, with a stop to change pens between them
    const passes = passList();
    if (passes.length > 1) {
      body.append(el('div', { className: 'row' }, [
        el('label', { textContent: 'Passes' }),
        el('span', { textContent: passes.map(penName).join(' → ') + ' (pen change between each)' }),
      ]));
    }

    // Progress bar
    if ((active || state === 'penchange') && paths.length) {
      const done = paths.slice(0, currentPathIdx).length;
      const pct = Math.round(done / paths.length * 100);
      const bar = el('div', { className: 'prog' }, [el('div', { className: 'prog-bar', style: `width:${pct}%` })]);
      body.append(bar);
    }

    // Status message
    body.append(el('div', { className: 'msg' + (state === 'error' ? ' bad' : ''), textContent: message }));

    // Actions
    const acts = el('div', { className: 'row' });
    if (connected && svgText && ['idle', 'ready', 'done', 'error'].includes(state)) {
      const startFresh = () => { svgText = sketchSVG() || svgText; startPlot(); };
      acts.append(button(state === 'done' ? 'Plot again' : 'Start plot', 'go', state === 'done' ? startPlot : startFresh));
      if (state === 'done') {
        acts.append(button('Plot new', '', startFresh));
      }
    }
    if (state === 'plotting') {
      acts.append(button('Pause', 'stop', () => { pauseRequested = true; setState('paused', 'Pausing…'); }));
      acts.append(button('Cancel', 'stop', () => { stopRequested = true; }));
    }
    if (state === 'paused') {
      acts.append(button('Resume', 'go', () => { pauseRequested = false; setState('plotting', 'Plotting…'); }));
      acts.append(button('Cancel', 'stop', () => { stopRequested = true; pauseRequested = false; }));
    }
    if (state === 'penchange') {
      acts.append(button('Continue', 'go', () => { penChangeWaiting = false; }));
      acts.append(button('Cancel', 'stop', () => { stopRequested = true; penChangeWaiting = false; }));
    }
    body.append(acts);

    // Notify when a plot stops: a Mac banner from the browser, nothing leaves the computer
    const notify = el('input', { type: 'checkbox', checked: notifyOn });
    notify.onchange = () => setNotify(notify.checked);
    const notifyKids = [el('label', {}, [notify, el('span', { textContent: ' Notify me at pen changes and when a plot stops' })])];
    if (notifyOn) notifyKids.push(button('Test', '', () => {
      try { new Notification('Serial Plot', { body: 'Notifications are on.', tag: 'serialplot' }); }
      catch (e) { message = 'Could not show a notification: ' + e.message; render(); }
    }));
    body.append(el('div', { className: 'row' }, notifyKids));

    // Pen setup
    const pausing = state === 'paused' && !parked;
    if (connected && !active && !pausing) {
      const manual = fn => () => { manualJob = manualJob.then(fn); };
      body.append(el('div', { className: 'row sep' }, [el('label', { textContent: 'Setup' })]));
      body.append(el('div', { className: 'row', style: 'margin-top:4px' }, [
        button('Pen up',      '', manual(penUp)),
        button('Pen down',    '', manual(penDown)),
        button('Return home', '', manual(goHome)),
      ]));
    }
  }

  async function startPlot() {
    if (!svgText || !port) return;
    paths = parseSVG(svgText);
    currentPathIdx = 0;
    state = 'plotting';
    plotStartedAt = Date.now();
    const job = generation;
    try {
      if (MACHINES[machine].protocol === 'grbl') await plotGRBL();
      else await plotEBB();
    } catch (e) {
      if (job === generation) setState('error', e.message);
    }
  }

  async function penUp() {
    try {
      if (MACHINES[machine].protocol === 'grbl') await sendGRBL(gPenUp());
      else { await configureEBBServo(); await sendEBB(`SP,1,${EBB.penUpDur}\r`); }
    } catch (e) { setState('error', e.message); }
  }

  async function penDown() {
    try {
      if (MACHINES[machine].protocol === 'grbl') await sendGRBL(gPenDown());
      else { await configureEBBServo(); await sendEBB(`SP,0,${EBB.penDownDur}\r`); }
    } catch (e) { setState('error', e.message); }
  }

  async function setHome() {
    // $SLP wakes the DrawCore motors and zeroes all position counters to the
    // current carriage position. Must be called with carriage at the home corner.
    try {
      await sendGRBL('$SLP\n');
      setState(state, 'Home set. Ready to plot.');
    } catch (e) { setState('error', e.message); }
  }

  async function goHome() {
    try {
      if (MACHINES[machine].protocol === 'grbl') {
        await sendGRBL(gPenUp());
        await sendGRBL(gRapid(0, 0)); // absolute 0,0 = home (where $SLP zeroed)
      } else {
        await configureEBBServo();
        await sendEBB(`SP,1,${EBB.penUpDur}\r`);
        await sleep(EBB.penUpDur);
        await sendEBB('EM,1,1\r');
        await ebbMoveSteps(0, 0);
      }
    } catch (e) { setState('error', e.message); }
  }

  function build() {
    document.head.append(el('style', { textContent: CSS }));
    const close = el('button', { className: 'x', textContent: '×', title: 'Close' });
    close.onclick = hide;
    panel = el('div', { id: 'serialplot' }, [
      el('div', { className: 'row head' }, [
        el('h3', {}, [el('span', { className: 'dot' }), el('span', { textContent: ' Serial Plotter' })]),
        close,
      ]),
      el('div', { className: 'body' }),
    ]);
    ['mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'keydown', 'keypress', 'keyup', 'wheel']
      .forEach(t => panel.addEventListener(t, e => e.stopPropagation()));
    document.body.append(panel);
  }

  function hide() {
    if (panel) panel.style.display = 'none';
  }

  // opts.actualSize: plot at 1:1 from the sheet's corner instead of fitting to the paper.
  // opts.paper / opts.machine: preselect a PAPERS / MACHINES key (the machine only while not
  // connected, since the port was opened for the machine chosen then).
  function open(svg, opts) {
    actualSize = !!(opts && opts.actualSize);
    if (opts && PAPERS[opts.paper] && state !== 'plotting' && state !== 'penchange') paper = opts.paper;
    if (opts && MACHINES[opts.machine] && !port) machine = opts.machine;
    if (!('serial' in navigator)) {
      alert('Web Serial is not supported in this browser.\nUse Chrome or Edge.');
      return;
    }
    if (!panel) build();
    panel.style.display = '';
    svgText = svg;
    if (state === 'disconnected') message = 'Click Connect USB to begin.';
    else if (state === 'idle') message = 'Ready — click Start plot.';
    render();
  }

  function attach(config) {
    getSVGFn = config.getSVG;
    const btn = typeof config.button === 'string' ? document.querySelector(config.button) : config.button;
    btn.addEventListener('click', () => open(config.getSVG()));
  }

  window.SerialPlot = { open, attach, hide };
})();

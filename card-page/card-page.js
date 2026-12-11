/*!
 * card-page.js v1.0.0
 * Two photos of an ID card -> one clean A4 page (single-page PDF).
 * Client-side only: no network, no upload, no storage.
 * OpenCV.js is loaded lazily from a local path the first time it is needed.
 *
 * Public API: window.CardPage
 *   CardPage.mount(rootEl, options)      -> instance (builds the Arabic UI)
 *   CardPage.processor(options)          -> Promise<processor> (no UI, for tests/integration)
 *   CardPage.loadOpenCV(src)             -> Promise<cv>
 *   CardPage.detectQuad(cv, canvas, o)   -> {quad, score, method}
 *   CardPage.warpCard(cv, canvas, quad, o) -> {canvas, rotation}
 *   CardPage.composeA4(front, back, o)   -> canvas
 *   CardPage.toPdf(canvas, o)            -> Promise<Blob>
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.CardPage = factory(); }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = '1.0.0';
  var ID1_ASPECT = 85.6 / 54; // ISO/IEC 7810 ID-1 card, 1.5852

  var LABELS_AR = {
    note: 'الصور تُعالَج على جهازك فقط، ولا تُرسَل ولا تُحفَظ في أي مكان.',
    frontTitle: 'الوجه الأمامي',
    backTitle: 'الوجه الخلفي',
    pick: 'اختر صورة',
    retake: 'تغيير الصورة',
    remove: 'حذف',
    hint: 'صوّر البطاقة كاملة على سطح داكن وبعيدًا عن الانعكاسات',
    editorTitle: 'عدّل إطار البطاقة',
    editorTip: 'اسحب الأركان الأربعة لتطابق حدود البطاقة',
    redetect: 'كشف تلقائي',
    rotate: 'تدوير دقيق',
    apply: 'تطبيق',
    close: 'إغلاق',
    previewTitle: 'معاينة الصفحة (A4)',
    download: 'تحميل PDF',
    loadingTool: 'جارٍ تجهيز أداة المعالجة…',
    detecting: 'جارٍ كشف البطاقة…',
    working: 'جارٍ المعالجة…',
    ready: 'جاهز',
    empty: 'أضف صورة واحدة على الأقل',
    fallbackWarn: 'لم أجد حدود البطاقة بثقة كافية، اضبط الأركان يدويًا',
    deskewInfo: 'صحّحنا الميل تلقائيًا بمقدار {deg}°',
    singleSideNote: 'صورة واحدة: ستُوسَّط في الصفحة',
    loadError: 'تعذّر تحميل أداة المعالجة. تأكّد من وجود ملف opencv.js في المسار المحدد.',
    imageError: 'تعذّر قراءة الصورة، جرّب صورة أخرى.',
    heicError: 'الصورة بصيغة HEIC بتاعة الآيفون، والمتصفح ده مش عارف يقراها. من الاستوديو اختار «تنزيل بصيغة JPG» أو حوّلها لـJPG وارفعها تاني.',
    pdfError: 'تعذّر إنشاء ملف PDF.'
  };

  var DEFAULTS = {
    opencvSrc: 'vendor/opencv.js',
    labels: LABELS_AR,
    cardAspect: ID1_ASPECT,
    maxSourceSide: 2600,
    maxCardWidth: 2400,
    detectMaxSide: 1100,
    autoDeskew: true,
    insetPct: 0.004,
    borderTrimPct: 0.004,
    page: { widthMm: 210, heightMm: 297, marginMm: 18, gapMm: 16, background: '#ffffff' },
    pdf: { dpi: 300, quality: 0.92, fileName: 'id-card.pdf' },
    preload: false,
    onReady: null,
    onChange: null,
    onError: null
  };

  // ---------------------------------------------------------------- utils
  function merge(base, extra) {
    var out = {}, k;
    for (k in base) { if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k]; }
    for (k in extra) {
      if (!Object.prototype.hasOwnProperty.call(extra, k)) continue;
      var v = extra[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
        out[k] = merge(base[k], v);
      } else { out[k] = v; }
    }
    return out;
  }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function dist(a, b) { var dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); }
  function makeCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
    return c;
  }
  function canvasToMat(cv, canvas) {
    var ctx = canvas.getContext('2d');
    var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return cv.matFromImageData(img);
  }

  function matToCanvas(cv, mat, canvas) {
    var ctx = canvas.getContext('2d');
    var img = ctx.createImageData(mat.cols, mat.rows);
    var n = mat.cols * mat.rows * 4;
    img.data.set(new Uint8ClampedArray(mat.data.buffer, mat.data.byteOffset, n));
    ctx.putImageData(img, 0, 0);
  }

  function polyArea(pts) {
    var a = 0;
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i], q = pts[(i + 1) % pts.length];
      a += p.x * q.y - q.x * p.y;
    }
    return Math.abs(a) / 2;
  }
  function centroid(pts) {
    var x = 0, y = 0;
    for (var i = 0; i < pts.length; i++) { x += pts[i].x; y += pts[i].y; }
    return { x: x / pts.length, y: y / pts.length };
  }
  function cross(o, a, b) { return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); }

  /** Order 4 points as [top-left, top-right, bottom-right, bottom-left]. */
  function orderQuad(pts) {
    var c = centroid(pts);
    var sorted = pts.slice().sort(function (a, b) {
      return Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x);
    });
    if (cross(sorted[0], sorted[1], sorted[2]) < 0) sorted.reverse();
    var start = 0, best = Infinity;
    for (var i = 0; i < 4; i++) {
      var s = sorted[i].x + sorted[i].y;
      if (s < best) { best = s; start = i; }
    }
    var out = [];
    for (var j = 0; j < 4; j++) out.push({ x: sorted[(start + j) % 4].x, y: sorted[(start + j) % 4].y });
    return out;
  }

  function interiorAngles(q) {
    var out = [];
    for (var i = 0; i < 4; i++) {
      var p = q[(i + 3) % 4], o = q[i], n = q[(i + 1) % 4];
      var v1 = { x: p.x - o.x, y: p.y - o.y }, v2 = { x: n.x - o.x, y: n.y - o.y };
      var d = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
      out.push(Math.acos(clamp(d, -1, 1)) * 180 / Math.PI);
    }
    return out;
  }

  function quadSides(q) {
    return {
      w: (dist(q[0], q[1]) + dist(q[3], q[2])) / 2,
      h: (dist(q[0], q[3]) + dist(q[1], q[2])) / 2
    };
  }

  /** Total-least-squares line through points: {p:{x,y}, d:{x,y}} (d is unit). */
  function fitLine(points) {
    var n = points.length, mx = 0, my = 0, i;
    for (i = 0; i < n; i++) { mx += points[i].x; my += points[i].y; }
    mx /= n; my /= n;
    var sxx = 0, sxy = 0, syy = 0;
    for (i = 0; i < n; i++) {
      var dx = points[i].x - mx, dy = points[i].y - my;
      sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
    }
    var theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { p: { x: mx, y: my }, d: { x: Math.cos(theta), y: Math.sin(theta) } };
  }

  function lineIntersect(a, b) {
    var den = a.d.x * b.d.y - a.d.y * b.d.x;
    if (Math.abs(den) < 1e-9) return null;
    var t = ((b.p.x - a.p.x) * b.d.y - (b.p.y - a.p.y) * b.d.x) / den;
    return { x: a.p.x + a.d.x * t, y: a.p.y + a.d.y * t };
  }

  /** Move a line sideways by `d` (positive = toward -normal). */
  function offsetLine(line, d) {
    var nx = -line.d.y, ny = line.d.x;
    return { p: { x: line.p.x + nx * d, y: line.p.y + ny * d }, d: line.d };
  }

  function sideLines(q) {
    var lines = [];
    for (var i = 0; i < 4; i++) {
      var p = q[i], n = q[(i + 1) % 4];
      var len = dist(p, n) || 1;
      lines.push({ p: { x: p.x, y: p.y }, d: { x: (n.x - p.x) / len, y: (n.y - p.y) / len } });
    }
    return lines;
  }

  function linesToQuad(lines) {
    var q = [];
    for (var i = 0; i < 4; i++) {
      var pt = lineIntersect(lines[(i + 3) % 4], lines[i]);
      if (!pt) return null;
      q.push(pt);
    }
    return q;
  }

  /** Shrink a quad inward by `d` px along each edge normal. */
  function insetQuad(q, d) {
    if (!(d > 0)) return q;
    var c = centroid(q), lines = sideLines(q), out = [];
    for (var i = 0; i < 4; i++) {
      var l = lines[i];
      var nx = -l.d.y, ny = l.d.x;
      var toC = (c.x - l.p.x) * nx + (c.y - l.p.y) * ny;
      out.push(toC >= 0 ? offsetLine(l, d) : offsetLine(l, -d));
    }
    var res = linesToQuad(out);
    return res && polyArea(res) > polyArea(q) * 0.5 ? res : q;
  }

  function pointInQuad(pt, q) {
    var inside = false;
    for (var i = 0, j = 3; i < 4; j = i++) {
      var a = q[i], b = q[j];
      if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < (b.x - a.x) * (pt.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }

  // ---------------------------------------------------------------- images
  function loadBitmap(source, maxSide) {
    var isBlob = source && (typeof Blob !== 'undefined') && (source instanceof Blob);
    var p = isBlob && typeof createImageBitmap === 'function'
      ? createImageBitmap(source, { imageOrientation: 'from-image' })
      : Promise.resolve(source);
    return p.then(function (img) {
      var w = img.width || img.naturalWidth, h = img.height || img.naturalHeight;
      if (!w || !h) throw new Error('image-error');
      var s = Math.min(1, (maxSide || 2600) / Math.max(w, h));
      var c = makeCanvas(w * s, h * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      if (isBlob && typeof img.close === 'function') img.close();
      return c;
    });
  }

  // ---------------------------------------------------------------- opencv
  var cvPromise = null;

  /**
   * Emscripten's Module carries a `then` method, which makes it a thenable.
   * Resolving a promise with it would make the promise adopt itself and never
   * settle, so the property is dropped once the runtime is up.
   */
  function detachThenable(cv) {
    if (cv && typeof cv.then === 'function') {
      try { delete cv.then; } catch (e) { try { cv.then = undefined; } catch (e2) { /* ignore */ } }
    }
    return cv;
  }

  function loadOpenCV(src) {
    if (cvPromise) return cvPromise;
    cvPromise = new Promise(function (resolve, reject) {
      var g = typeof self !== 'undefined' ? self : window;
      if (g.cv && g.cv.Mat) { resolve(detachThenable(g.cv)); return; }
      var done = false;
      function ok() {
        if (done) return;
        if (g.cv && g.cv.Mat) { done = true; resolve(detachThenable(g.cv)); }
      }
      function fail(err) {
        if (done) return;
        done = true;
        cvPromise = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
      var s = document.createElement('script');
      s.src = src || 'vendor/opencv.js';
      s.async = true;
      s.onload = function () {
        if (!g.cv) { fail(new Error('opencv-missing-global')); return; }
        if (g.cv.Mat) { ok(); return; }
        try { g.cv['onRuntimeInitialized'] = ok; } catch (e) { /* ignore */ }
        var tries = 0;
        var iv = setInterval(function () {
          tries++;
          if (g.cv && g.cv.Mat) { clearInterval(iv); ok(); }
          else if (tries > 1200) { clearInterval(iv); fail(new Error('opencv-init-timeout')); }
        }, 50);
      };
      s.onerror = function () { fail(new Error('opencv-load-failed')); };
      document.head.appendChild(s);
    });
    return cvPromise;
  }

  // ---------------------------------------------------------------- detection
  function matPoints(mat) {
    var pts = [], d = mat.data32S;
    for (var i = 0; i < mat.rows; i++) pts.push({ x: d[i * 2], y: d[i * 2 + 1] });
    return pts;
  }

  function rotatedRectPoints(r) {
    var a = r.angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    var w = r.size.width / 2, h = r.size.height / 2;
    var dx = [-w, w, w, -w], dy = [-h, -h, h, h], out = [];
    for (var i = 0; i < 4; i++) {
      out.push({ x: r.center.x + dx[i] * c - dy[i] * s, y: r.center.y + dx[i] * s + dy[i] * c });
    }
    return out;
  }

  function minAreaRectFill(quad) {
    var best = Infinity;
    for (var i = 0; i < 4; i++) {
      var a = quad[i], b = quad[(i + 1) % 4];
      var ux = b.x - a.x, uy = b.y - a.y, L = Math.hypot(ux, uy) || 1;
      ux /= L; uy /= L;
      var minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (var j = 0; j < 4; j++) {
        var pu = quad[j].x * ux + quad[j].y * uy;
        var pv = -quad[j].x * uy + quad[j].y * ux;
        if (pu < minU) minU = pu; if (pu > maxU) maxU = pu;
        if (pv < minV) minV = pv; if (pv > maxV) maxV = pv;
      }
      var area = (maxU - minU) * (maxV - minV);
      if (area < best) best = area;
    }
    return best;
  }

  /** Geometry-only score for a candidate quad; 0 means reject. */
  function scoreQuad(quad, imgW, imgH) {
    var area = polyArea(quad);
    var frac = area / (imgW * imgH);
    if (frac < 0.05 || frac > 0.995) return 0;
    var angles = interiorAngles(quad), dev = 0;
    for (var i = 0; i < 4; i++) dev = Math.max(dev, Math.abs(angles[i] - 90));
    if (dev > 34) return 0;
    var sAng = clamp(1 - dev / 55, 0, 1);
    var s = quadSides(quad);
    var aspect = Math.max(s.w, s.h) / (Math.min(s.w, s.h) || 1);
    if (aspect < 1.08 || aspect > 2.9) return 0;
    var sAsp = aspect < 1.3 ? 1 - (1.3 - aspect) / 0.5 : (aspect > 2.0 ? 1 - (aspect - 2.0) / 0.9 : 1);
    sAsp = clamp(sAsp, 0, 1);
    var rectArea = minAreaRectFill(quad);
    var sFill = clamp(area / (rectArea || 1), 0, 1);
    return Math.pow(frac, 0.35) * sAng * sAsp * Math.pow(sFill, 1.2);
  }

  /** A card is usually clearly brighter or darker than the surface under it. */
  function contrastFactor(quad, gray) {
    var data = gray.data, gw = gray.cols, gh = gray.rows;
    var inSum = 0, inN = 0, outSum = 0, outN = 0, step = 14;
    for (var y = 0; y < gh; y += step) {
      for (var x = 0; x < gw; x += step) {
        var v = data[y * gw + x];
        if (pointInQuad({ x: x, y: y }, quad)) { inSum += v; inN++; }
        else { outSum += v; outN++; }
      }
    }
    if (inN < 20 || outN < 20) return 1;
    var contrast = Math.abs(inSum / inN - outSum / outN);
    return clamp(0.35 + contrast / 12, 0.35, 1);
  }

  /** Sub-pixel corner refinement by fitting the four edges of the raw contour. */
  function refineQuad(rawPts, quad, diag) {
    var lines = [], sides = [];
    for (var i = 0; i < 4; i++) {
      var p0 = quad[i], p1 = quad[(i + 1) % 4];
      var vx = p1.x - p0.x, vy = p1.y - p0.y, L2 = vx * vx + vy * vy;
      if (L2 < 1) return null;
      var L = Math.sqrt(L2), near = [];
      for (var j = 0; j < rawPts.length; j++) {
        var q = rawPts[j];
        var t = ((q.x - p0.x) * vx + (q.y - p0.y) * vy) / L2;
        if (t <= 0.18 || t >= 0.82) continue;
        var perp = Math.abs((q.x - p0.x) * vy - (q.y - p0.y) * vx) / L;
        if (perp <= 0.012 * diag + 2) near.push(q);
      }
      if (near.length < 10) return null;
      lines.push(fitLine(near));
      sides.push(L);
    }
    var out = linesToQuad(lines);
    if (!out) return null;
    for (var k = 0; k < 4; k++) {
      if (dist(out[k], quad[k]) > 0.06 * diag) return null;
    }
    var a0 = polyArea(quad), a1 = polyArea(out);
    if (a1 < a0 * 0.75 || a1 > a0 * 1.15) return null;
    for (var m = 0; m < 4; m++) {
      var ang = interiorAngles(out)[m];
      if (ang < 40 || ang > 140) return null;
    }
    return out;
  }

  function detectQuad(cv, sourceCanvas, opts) {
    opts = opts || {};
    var maxSide = opts.detectMaxSide || 1100;
    var scale = Math.min(1, maxSide / Math.max(sourceCanvas.width, sourceCanvas.height));
    var small = makeCanvas(sourceCanvas.width * scale, sourceCanvas.height * scale);
    small.getContext('2d').drawImage(sourceCanvas, 0, 0, small.width, small.height);

    var rgba = canvasToMat(cv, small);
    var gray = new cv.Mat();
    var blurred = new cv.Mat();
    var cands = [];
    try {
      cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);
      var gw = small.width, gh = small.height;
      var diag = Math.hypot(gw, gh);

      // median grey -> adaptive Canny thresholds
      var hist = new Uint32Array(256), total = 0, i;
      for (i = 0; i < blurred.data.length; i++) { hist[blurred.data[i]]++; total++; }
      var acc = 0, median = 128;
      for (i = 0; i < 256; i++) { acc += hist[i]; if (acc >= total / 2) { median = i; break; } }

      var strategies = [
        { name: 'canny', sigma: 0.33, dilate: 2 },
        { name: 'canny', sigma: 0.66, dilate: 1 },
        { name: 'adaptive' },
        { name: 'otsu' }
      ];

      for (var si = 0; si < strategies.length; si++) {
        var st = strategies[si], bin = new cv.Mat();
        if (opts.debug) console.log('strategy', st.name, si, Date.now());
        try {
          if (st.name === 'canny') {
            var lo = Math.max(0, (1 - st.sigma) * median), hi = Math.min(255, (1 + st.sigma) * median);
            cv.Canny(blurred, bin, lo, hi, 3, false);
            if (st.dilate > 0) {
              var kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
              cv.dilate(bin, bin, kernel, new cv.Point(-1, -1), st.dilate);
              kernel.delete();
            }
          } else if (st.name === 'adaptive') {
            cv.adaptiveThreshold(blurred, bin, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, 31, 7);
            var k1 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
            cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, k1);
            k1.delete();
          } else {
            cv.threshold(blurred, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
            var k2 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
            cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, k2);
            k2.delete();
          }
          collectCandidates(cv, bin, gw, gh, diag, blurred, cands);
          if (opts.debug) console.log('  cands', cands.length, Date.now());
        } finally { bin.delete(); }
      }

      if (!cands.length) {
        return {
          quad: fallbackQuad(gw, gh, opts.cardAspect || ID1_ASPECT),
          score: 0, method: 'fallback', scale: 1 / scale, width: gw, height: gh
        };
      }
      if (opts.debug) console.log('scoring', Date.now());
      cands.sort(function (a, b) { return b.score - a.score; });
      var top = cands.slice(0, 12);
      for (var ti = 0; ti < top.length; ti++) top[ti].score *= contrastFactor(top[ti].quad, blurred);
      top.sort(function (a, b) { return b.score - a.score; });
      var best = top[0];
      var quad = best.quad;
      if (best.raw && best.raw.length > 8) {
        var refined = refineQuad(best.raw, quad, diag);
        if (refined) quad = refined;
      }
      return {
        quad: quad.map(function (p) { return { x: p.x / scale, y: p.y / scale }; }),
        score: best.score, method: best.method, scale: 1 / scale,
        width: small.width, height: small.height
      };
    } finally {
      rgba.delete(); gray.delete(); blurred.delete();
    }
  }

  function fallbackQuad(w, h, aspect) {
    var cw = w * 0.86, ch = cw / aspect;
    if (ch > h * 0.86) { ch = h * 0.86; cw = ch * aspect; }
    var x0 = (w - cw) / 2, y0 = (h - ch) / 2;
    return [{ x: x0, y: y0 }, { x: x0 + cw, y: y0 }, { x: x0 + cw, y: y0 + ch }, { x: x0, y: y0 + ch }];
  }

  function collectCandidates(cv, bin, gw, gh, diag, gray, out) {
    var contours = new cv.MatVector(), hier = new cv.Mat();
    try {
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      var minArea = 0.04 * gw * gh;
      for (var i = 0; i < contours.size(); i++) {
        var cnt = contours.get(i), approx = new cv.Mat(), approx2 = new cv.Mat();
        try {
          var area = cv.contourArea(cnt);
          if (area < minArea) continue;
          var peri = cv.arcLength(cnt, true);
          if (peri <= 0) continue;
          var quad = null, method = 'poly';
          var eps = [0.02, 0.03, 0.045, 0.012];
          for (var e = 0; e < eps.length; e++) {
            cv.approxPolyDP(cnt, approx, eps[e] * peri, true);
            if (approx.rows === 4 && cv.isContourConvex(approx)) { quad = matPoints(approx); break; }
          }
          if (!quad) {
            var rect = cv.minAreaRect(cnt);
            var rArea = rect.size.width * rect.size.height;
            if (rArea > 0 && area / rArea > 0.9) { quad = rotatedRectPoints(rect); method = 'minrect'; }
          }
          if (!quad) continue;
          quad = orderQuad(quad);
          var score = scoreQuad(quad, gw, gh);
          if (score <= 0) continue;
          var raw = area > 0.08 * gw * gh ? matPoints(cnt) : [];
          out.push({ quad: quad, score: score, method: method, raw: raw });
          if (out.length > 900) return;
        } finally { cnt.delete(); approx.delete(); approx2.delete(); }
      }
    } finally {
      contours.delete(); hier.delete();
    }
  }

  // ---------------------------------------------------------------- warp + deskew
  function cropMat(cv, mat, x, y, w, h) {
    x = clamp(Math.round(x), 0, mat.cols - 1);
    y = clamp(Math.round(y), 0, mat.rows - 1);
    w = clamp(Math.round(w), 1, mat.cols - x);
    h = clamp(Math.round(h), 1, mat.rows - y);
    var roi = mat.roi(new cv.Rect(x, y, w, h));
    var out = roi.clone();
    roi.delete();
    return out;
  }

  /** Row-profile sharpness of a binary image: peaks when text lines are level. */
  function profileScore(bin, gw, gh) {
    var data = bin.data, prev = 0, score = 0;
    for (var y = 0; y < gh; y++) {
      var rowSum = 0, base = y * gw;
      for (var x = 0; x < gw; x++) rowSum += data[base + x];
      var d = rowSum - prev;
      score += d * d;
      prev = rowSum;
    }
    return score;
  }

  function estimateSkew(cv, grayMat) {
    var maxW = 520;
    var scale = Math.min(1, maxW / grayMat.cols);
    var small = new cv.Mat();
    if (scale < 1) cv.resize(grayMat, small, new cv.Size(Math.round(grayMat.cols * scale), Math.round(grayMat.rows * scale)), 0, 0, cv.INTER_AREA);
    else grayMat.copyTo(small);
    // ignore the outer 10%: the card border itself must not drive the angle
    var inner = cropMat(cv, small, small.cols * 0.10, small.rows * 0.10, small.cols * 0.80, small.rows * 0.80);
    small.delete();

    var rot = new cv.Mat(), bin = new cv.Mat(), M = new cv.Mat();
    function scoreAt(deg) {
      var rad = deg * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
      var cx = inner.cols / 2, cy = inner.rows / 2;
      M.delete();
      M = cv.matFromArray(2, 3, cv.CV_64F, [c, s, (1 - c) * cx - s * cy, -s, c, s * cx + (1 - c) * cy]);
      cv.warpAffine(inner, rot, M, new cv.Size(inner.cols, inner.rows), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
      cv.threshold(rot, bin, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
      return profileScore(bin, bin.cols, bin.rows);
    }
    try {
      var base = scoreAt(0), best = 0, bestScore = base, a;
      for (a = -6; a <= 6.001; a += 1) {
        if (Math.abs(a) < 0.01) continue;
        var sc = scoreAt(a);
        if (sc > bestScore) { bestScore = sc; best = a; }
      }
      for (a = best - 1; a <= best + 1.001; a += 0.2) {
        var sc2 = scoreAt(a);
        if (sc2 > bestScore) { bestScore = sc2; best = Math.round(a * 10) / 10; }
      }
      if (Math.abs(best) < 0.35 || bestScore < base * 1.05) return 0;
      return best;
    } finally {
      rot.delete(); bin.delete(); M.delete(); inner.delete();
    }
  }

  function rotateMat(cv, mat, deg, aspect) {
    if (Math.abs(deg) < 0.05) return mat.clone();
    var rad = Math.abs(deg) * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
    var w = mat.cols, h = mat.rows;
    var W2 = Math.ceil(w * c + h * s), H2 = Math.ceil(w * s + h * c);
    var M = cv.getRotationMatrix2D(new cv.Point(w / 2, h / 2), deg, 1);
    M.data64F[2] += W2 / 2 - w / 2;
    M.data64F[5] += H2 / 2 - h / 2;
    var rot = new cv.Mat(), out;
    try {
      cv.warpAffine(mat, rot, M, new cv.Size(W2, H2), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
      // largest axis-aligned rect of the card aspect that fits inside the rotated card
      var a = Math.min((w / 2) / (c + s / aspect), (h / 2) / (s + c / aspect));
      var cw = 2 * a, ch = 2 * a / aspect;
      var crop = cropMat(cv, rot, (W2 - cw) / 2, (H2 - ch) / 2, cw, ch);
      out = new cv.Mat();
      cv.resize(crop, out, new cv.Size(w, h), 0, 0, cv.INTER_CUBIC);
      crop.delete();
    } finally {
      M.delete(); rot.delete();
    }
    return out;
  }

  function warpCard(cv, sourceCanvas, quad, opts) {
    opts = opts || {};
    var aspect = opts.cardAspect || ID1_ASPECT;
    var q = orderQuad(quad);
    var sides = quadSides(q);
    if (sides.w < 40 || sides.h < 25) throw new Error('quad-too-small');
    q = insetQuad(q, Math.max(0.5, (opts.insetPct || 0.004) * Math.min(sides.w, sides.h)));

    var src = canvasToMat(cv, sourceCanvas);
    var out = new cv.Mat(), card = null;
    try {
      var W = Math.round(sides.w), H = Math.round(sides.h);
      var srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, [q[0].x, q[0].y, q[1].x, q[1].y, q[2].x, q[2].y, q[3].x, q[3].y]);
      var dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W - 1, 0, W - 1, H - 1, 0, H - 1]);
      var M = cv.getPerspectiveTransform(srcPts, dstPts);
      cv.warpPerspective(src, out, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
      srcPts.delete(); dstPts.delete(); M.delete();

      // snap to the canonical card aspect (centre crop)
      var cw = W, ch = H;
      if (W / H > aspect) { cw = Math.round(H * aspect); ch = H; }
      else { ch = Math.round(W / aspect); cw = W; }
      card = cropMat(cv, out, (W - cw) / 2, (H - ch) / 2, cw, ch);
      out.delete(); out = null;

      var rotation = 0;
      if (opts.autoDeskew !== false) {
        var gray = new cv.Mat();
        cv.cvtColor(card, gray, cv.COLOR_RGBA2GRAY);
        try { rotation = estimateSkew(cv, gray); } finally { gray.delete(); }
        if (rotation) {
          var rotated = rotateMat(cv, card, -rotation, aspect);
          card.delete(); card = rotated;
        }
      }

      // trim the outermost sliver (warp interpolation halo / card edge)
      var trimPct = opts.borderTrimPct === undefined ? 0.004 : opts.borderTrimPct;
      if (trimPct > 0) {
        var tx = Math.round(card.cols * trimPct), ty = Math.round(card.rows * trimPct);
        var trimmed = cropMat(cv, card, tx, ty, card.cols - 2 * tx, card.rows - 2 * ty);
        card.delete(); card = trimmed;
      }

      var maxW = opts.maxCardWidth || 2400;
      if (card.cols > maxW) {
        var small = new cv.Mat();
        cv.resize(card, small, new cv.Size(maxW, Math.round(maxW / aspect)), 0, 0, cv.INTER_AREA);
        card.delete(); card = small;
      }

      var canvas = makeCanvas(card.cols, card.rows);
      matToCanvas(cv, card, canvas);
      return { canvas: canvas, rotation: rotation, width: card.cols, height: card.rows };
    } finally {
      src.delete(); out && out.delete(); card && card.delete();
    }
  }

  // ---------------------------------------------------------------- page + pdf
  function composeA4(frontCanvas, backCanvas, opts) {
    opts = opts || {};
    var page = merge(DEFAULTS.page, opts.page);
    var dpi = (opts.dpi || (opts.pdf && opts.pdf.dpi) || 300);
    var aspect = opts.cardAspect || ID1_ASPECT;
    var mm = function (v) { return Math.round(v / 25.4 * dpi); };
    var W = mm(page.widthMm), H = mm(page.heightMm);
    var margin = mm(page.marginMm), gap = mm(page.gapMm);
    var canvas = makeCanvas(W, H);
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = page.background || '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    var availW = W - 2 * margin, availH = H - 2 * margin;
    var sides = [frontCanvas, backCanvas].filter(Boolean);
    if (!sides.length) return canvas;

    var cardW = availW, cardH = cardW / aspect;
    if (sides.length === 2) {
      var need = 2 * cardH + gap;
      if (need > availH) { var k = (availH - gap) / (2 * cardH); cardW *= k; cardH *= k; }
      var total = 2 * cardH + gap;
      var top = (H - total) / 2;
      if (frontCanvas) ctx.drawImage(frontCanvas, (W - cardW) / 2, top, cardW, cardH);
      if (backCanvas) ctx.drawImage(backCanvas, (W - cardW) / 2, top + cardH + gap, cardW, cardH);
    } else {
      if (cardH > availH) { cardH = availH; cardW = cardH * aspect; }
      ctx.drawImage(sides[0], (W - cardW) / 2, (H - cardH) / 2, cardW, cardH);
    }
    return canvas;
  }

  function jpegBytes(canvas, quality) {
    return new Promise(function (resolve, reject) {
      if (!canvas.toBlob) { reject(new Error('no-toblob')); return; }
      canvas.toBlob(function (blob) {
        if (!blob) { reject(new Error('jpeg-encode-failed')); return; }
        if (blob.arrayBuffer) blob.arrayBuffer().then(function (ab) { resolve(new Uint8Array(ab)); }, reject);
        else {
          var fr = new FileReader();
          fr.onload = function () { resolve(new Uint8Array(fr.result)); };
          fr.onerror = reject;
          fr.readAsArrayBuffer(blob);
        }
      }, 'image/jpeg', quality === undefined ? 0.92 : quality);
    });
  }

  /** Single-page A4 PDF with one embedded JPEG. No dependencies. */
  function buildPdf(jpeg, pxW, pxH, pageW, pageH) {
    var enc = new TextEncoder();
    var parts = [], offsets = [], length = 0;
    function push(chunk) {
      var bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
      parts.push(bytes);
      length += bytes.length;
      return bytes.length;
    }
    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    var objs = [];
    objs.push('<</Type/Catalog/Pages 2 0 R>>');
    objs.push('<</Type/Pages/Kids[3 0 R]/Count 1>>');
    objs.push('<</Type/Page/Parent 2 0 R/MediaBox[0 0 ' + pageW.toFixed(2) + ' ' + pageH.toFixed(2) +
      ']/Resources<</XObject<</Im0 4 0 R>>/ProcSet[/PDF/ImageC]>>/Contents 5 0 R>>');
    var stream = 'q ' + pageW.toFixed(2) + ' 0 0 ' + pageH.toFixed(2) + ' 0 0 cm /Im0 Do Q\n';
    for (var i = 0; i < 5; i++) {
      offsets[i] = length;
      if (i === 3) {
        push((i + 1) + ' 0 obj\n<</Type/XObject/Subtype/Image/Width ' + pxW + '/Height ' + pxH +
          '/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ' + jpeg.length + '>>\nstream\n');
        push(jpeg);
        push('\nendstream\nendobj\n');
      } else if (i === 4) {
        var sbytes = enc.encode(stream);
        push((i + 1) + ' 0 obj\n<</Length ' + sbytes.length + '>>\nstream\n');
        push(sbytes);
        push('\nendstream\nendobj\n');
      } else {
        push((i + 1) + ' 0 obj\n' + objs[i] + '\nendobj\n');
      }
    }
    var xref = length;
    var xrefStr = 'xref\n0 6\n0000000000 65535 f \n';
    for (var j = 0; j < 5; j++) {
      xrefStr += ('0000000000' + offsets[j]).slice(-10) + ' 00000 n \n';
    }
    xrefStr += 'trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF\n';
    push(xrefStr);
    var out = new Uint8Array(length), pos = 0;
    for (var k = 0; k < parts.length; k++) { out.set(parts[k], pos); pos += parts[k].length; }
    return new Blob([out], { type: 'application/pdf' });
  }

  function toPdf(pageCanvas, opts) {
    opts = opts || {};
    var pdf = merge(DEFAULTS.pdf, opts.pdf || {});
    var dpi = pdf.dpi || 300;
    var page = merge(DEFAULTS.page, opts.page || {});
    var pageW = page.widthMm / 25.4 * 72, pageH = page.heightMm / 25.4 * 72;
    return jpegBytes(pageCanvas, pdf.quality).then(function (bytes) {
      return buildPdf(bytes, pageCanvas.width, pageCanvas.height, pageW, pageH);
    });
  }

  // ---------------------------------------------------------------- UI
  function h(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function mount(rootEl, options) {
    if (!rootEl) throw new Error('root-required');
    var opts = merge(DEFAULTS, options || {});
    var L = opts.labels;
    var instance = {};
    var sides = { front: newSide(), back: newSide() };
    var active = null, cvRef = null, destroyed = false, lastPdf = null;

    function newSide() {
      return { source: null, quad: null, rotation: 0, deskew: 0, card: null, fileName: '', method: null, score: 0, viewScale: 1, drag: -1 };
    }

    rootEl.classList.add('cp');
    if (!rootEl.getAttribute('dir')) rootEl.setAttribute('dir', 'rtl');
    rootEl.innerHTML = '';

    var note = h('p', 'cp-note', L.note);
    var grid = h('div', 'cp-sides');
    var editor = h('div', 'cp-editor');
    var result = h('div', 'cp-result');
    rootEl.appendChild(note);
    rootEl.appendChild(grid);
    rootEl.appendChild(editor);
    rootEl.appendChild(result);

    var ui = { slots: {} };
    ['front', 'back'].forEach(function (side) {
      var box = h('div', 'cp-slot');
      box.setAttribute('data-side', side);
      var head = h('div', 'cp-slot-head');
      var title = h('span', 'cp-slot-title', side === 'front' ? L.frontTitle : L.backTitle);
      var remove = h('button', 'cp-link', L.remove);
      remove.type = 'button';
      head.appendChild(title); head.appendChild(remove);
      var empty = h('div', 'cp-slot-empty');
      var pickBtn = h('button', 'cp-btn cp-pick', L.pick);
      pickBtn.type = 'button';
      var input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/jpeg,image/png,image/webp,image/heic,image/heif,image/*';
      input.className = 'cp-file';
      var hint = h('span', 'cp-hint', L.hint);
      empty.appendChild(pickBtn); empty.appendChild(input); empty.appendChild(hint);
      var filled = h('div', 'cp-slot-filled');
      var thumb = document.createElement('canvas');
      thumb.className = 'cp-thumb';
      var badge = h('span', 'cp-badge');
      var editBtn = h('button', 'cp-btn cp-small', L.editorTitle);
      editBtn.type = 'button';
      filled.appendChild(thumb); filled.appendChild(badge); filled.appendChild(editBtn);
      box.appendChild(head); box.appendChild(empty); box.appendChild(filled);
      grid.appendChild(box);
      ui.slots[side] = { box: box, empty: empty, filled: filled, thumb: thumb, badge: badge, input: input, pick: pickBtn, edit: editBtn, remove: remove };
    });

    var edHead = h('div', 'cp-editor-head');
    var edTitle = h('span', 'cp-editor-title', L.editorTitle);
    var edClose = h('button', 'cp-link', L.close);
    edClose.type = 'button';
    edHead.appendChild(edTitle); edHead.appendChild(edClose);
    var stage = h('div', 'cp-stage');
    var overlay = document.createElement('canvas');
    overlay.className = 'cp-overlay';
    stage.appendChild(overlay);
    var tip = h('p', 'cp-tip', L.editorTip);
    var tools = h('div', 'cp-tools');
    var redetect = h('button', 'cp-btn', L.redetect);
    redetect.type = 'button';
    var rotWrap = h('label', 'cp-rot');
    var rotLabel = h('span', null, L.rotate);
    var rot = document.createElement('input');
    rot.type = 'range'; rot.min = '-8'; rot.max = '8'; rot.step = '0.1'; rot.value = '0';
    var rotOut = h('output', 'cp-rot-out', '0.0°');
    rotWrap.appendChild(rotLabel); rotWrap.appendChild(rot); rotWrap.appendChild(rotOut);
    var applyBtn = h('button', 'cp-btn cp-primary', L.apply);
    applyBtn.type = 'button';
    tools.appendChild(redetect); tools.appendChild(rotWrap); tools.appendChild(applyBtn);
    editor.appendChild(edHead); editor.appendChild(stage); editor.appendChild(tip); editor.appendChild(tools);
    editor.hidden = true;

    var resHead = h('div', 'cp-result-head', L.previewTitle);
    var pageWrap = h('div', 'cp-page-wrap');
    var pageCanvas = document.createElement('canvas');
    pageCanvas.className = 'cp-page';
    pageWrap.appendChild(pageCanvas);
    var actions = h('div', 'cp-actions');
    var download = h('button', 'cp-btn cp-primary cp-download', L.download);
    download.type = 'button'; download.disabled = true;
    var status = h('span', 'cp-status', '');
    actions.appendChild(download); actions.appendChild(status);
    result.appendChild(resHead); result.appendChild(pageWrap); result.appendChild(actions);
    ui.overlay = overlay; ui.pageCanvas = pageCanvas; ui.download = download; ui.status = status;
    ui.rot = rot; ui.rotOut = rotOut; ui.editor = editor; ui.edTitle = edTitle;

    function setStatus(text) { ui.status.textContent = text || ''; }

    function emit() {
      if (typeof opts.onChange === 'function') {
        try {
          opts.onChange({
            front: sides.front.card ? sides.front.card : null,
            back: sides.back.card ? sides.back.card : null,
            page: pageCanvas.width ? pageCanvas : null
          });
        } catch (e) { /* host callback must not break us */ }
      }
    }

    function ensureCV() {
      if (cvRef) return Promise.resolve(cvRef);
      setStatus(L.loadingTool);
      return loadOpenCV(opts.opencvSrc).then(function (cv) {
        cvRef = cv;
        if (typeof opts.onReady === 'function') { try { opts.onReady(instance); } catch (e) {} }
        return cv;
      }).catch(function (err) {
        setStatus(L.loadError);
        if (typeof opts.onError === 'function') { try { opts.onError(err); } catch (e) {} }
        throw err;
      });
    }

    // ---- per-side pipeline
    function setBusy(on) {
      rootEl.classList.toggle('cp-busy', !!on);
      [ui.download].forEach(function (b) { if (b) b.disabled = on || !pageCanvas.width; });
    }

    function applySide(side) {
      var s = sides[side];
      if (!s.source || !s.quad || !cvRef) return Promise.resolve();
      setBusy(true);
      return new Promise(function (resolve) {
        setTimeout(function () {
          try {
            var res = warpCard(cvRef, s.source, s.quad, opts);
            s.card = res.canvas;
            s.deskew = res.rotation;
            drawThumb(side);
            recompose();
          } catch (err) {
            setStatus(L.imageError);
            if (typeof opts.onError === 'function') { try { opts.onError(err); } catch (e) {} }
          }
          setBusy(false);
          resolve();
        }, 0);
      });
    }

    function drawThumb(side) {
      var s = sides[side], slot = ui.slots[side];
      if (!s.card) { slot.box.classList.remove('has-image'); return; }
      var w = 320, hh = Math.round(w / (opts.cardAspect || ID1_ASPECT));
      slot.thumb.width = w; slot.thumb.height = hh;
      slot.thumb.getContext('2d').drawImage(s.card, 0, 0, w, hh);
      slot.box.classList.add('has-image');
      var txt = s.method === 'fallback' ? L.fallbackWarn : (s.method === 'manual' ? L.apply : '');
      slot.badge.textContent = txt;
      slot.badge.hidden = !txt;
    }

    function recompose() {
      var f = sides.front.card, b = sides.back.card;
      if (!f && !b) {
        pageCanvas.width = 0; pageCanvas.height = 0;
        setStatus('');
        setBusy(false);
        return;
      }
      var page = composeA4(f, b, { page: opts.page, pdf: opts.pdf, cardAspect: opts.cardAspect });
      pageCanvas.width = page.width; pageCanvas.height = page.height;
      pageCanvas.getContext('2d').drawImage(page, 0, 0);
      lastPdf = null;
      ui.download.disabled = false;
      setStatus((!f || !b) ? L.singleSideNote : L.ready);
      emit();
    }

    // ---- editor overlay
    function openEditor(side) {
      if (!sides[side].source) return;
      active = side;
      ui.editor.hidden = false;
      ui.edTitle.textContent = (side === 'front' ? L.frontTitle : L.backTitle) + ' · ' + L.editorTitle;
      ui.rot.value = String(sides[side].rotation);
      ui.rotOut.textContent = Number(sides[side].rotation).toFixed(1) + '°';
      drawOverlay();
      ui.editor.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    function drawOverlay() {
      var s = active ? sides[active] : null;
      if (!s || !s.source) return;
      var availW = stage.clientWidth || 320;
      var maxH = Math.max(220, Math.min(window.innerHeight * 0.5, 480));
      var scale = Math.min(availW / s.source.width, maxH / s.source.height);
      var w = Math.max(1, Math.round(s.source.width * scale));
      var hh = Math.max(1, Math.round(s.source.height * scale));
      s.viewScale = scale;
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      overlay.style.width = w + 'px';
      overlay.style.height = hh + 'px';
      overlay.width = Math.round(w * dpr);
      overlay.height = Math.round(hh * dpr);
      var ctx = overlay.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, hh);
      ctx.drawImage(s.source, 0, 0, w, hh);
      if (!s.quad) return;
      var pts = s.quad.map(function (p) { return { x: p.x * scale, y: p.y * scale }; });
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, w, hh);
      ctx.moveTo(pts[0].x, pts[0].y);
      for (var i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(8, 12, 20, 0.45)';
      ctx.fill('evenodd');
      ctx.restore();
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (var j = 1; j < 4; j++) ctx.lineTo(pts[j].x, pts[j].y);
      ctx.closePath();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#2fd4a8';
      ctx.stroke();
      for (var k = 0; k < 4; k++) {
        ctx.beginPath();
        ctx.arc(pts[k].x, pts[k].y, 11, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#0f7a5f';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pts[k].x, pts[k].y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#0f7a5f';
        ctx.fill();
      }
    }

    function pointerPos(ev) {
      var r = overlay.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    }

    function onDown(ev) {
      var s = active ? sides[active] : null;
      if (!s || !s.quad) return;
      var p = pointerPos(ev), scale = s.viewScale;
      var best = -1, bestD = 30;
      for (var i = 0; i < 4; i++) {
        var d = Math.hypot(s.quad[i].x * scale - p.x, s.quad[i].y * scale - p.y);
        if (d < bestD) { bestD = d; best = i; }
      }
      if (best < 0) return;
      s.drag = best;
      s.method = 'manual';
      if (overlay.setPointerCapture) overlay.setPointerCapture(ev.pointerId);
      ev.preventDefault();
    }

    function onMove(ev) {
      var s = active ? sides[active] : null;
      if (!s || s.drag < 0) return;
      var p = pointerPos(ev), scale = s.viewScale || 1;
      s.quad[s.drag] = {
        x: clamp(p.x / scale, 0, s.source.width),
        y: clamp(p.y / scale, 0, s.source.height)
      };
      drawOverlay();
      ev.preventDefault();
    }

    function onUp(ev) {
      var s = active ? sides[active] : null;
      if (!s || s.drag < 0) return;
      s.drag = -1;
      if (overlay.releasePointerCapture && ev && ev.pointerId != null) {
        try { overlay.releasePointerCapture(ev.pointerId); } catch (e) {}
      }
      s.quad = orderQuad(s.quad);
      applySide(active);
    }

    overlay.addEventListener('pointerdown', onDown);
    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', onUp);
    overlay.addEventListener('pointercancel', onUp);

    // ---- wiring
    ['front', 'back'].forEach(function (side) {
      var slot = ui.slots[side];
      slot.pick.addEventListener('click', function () { slot.input.click(); });
      slot.input.addEventListener('change', function () {
        var f = slot.input.files && slot.input.files[0];
        slot.input.value = '';
        if (f) instance.setImage(side, f);
      });
      slot.edit.addEventListener('click', function () { openEditor(side); });
      slot.remove.addEventListener('click', function () { instance.clear(side); });
      slot.box.addEventListener('click', function (ev) {
        if (ev.target === slot.box || ev.target === slot.thumb) openEditor(side);
      });
    });

    edClose.addEventListener('click', function () { ui.editor.hidden = true; active = null; });
    redetect.addEventListener('click', function () { instance.detect(active); });
    applyBtn.addEventListener('click', function () { applySide(active); });
    rot.addEventListener('input', function () {
      var s = active ? sides[active] : null;
      if (!s) return;
      s.rotation = Number(rot.value);
      ui.rotOut.textContent = s.rotation.toFixed(1) + '°';
    });
    rot.addEventListener('change', function () { applySide(active); });

    ui.download.addEventListener('click', function () { instance.downloadPdf(); });

    var onResize = function () { if (active) drawOverlay(); };
    window.addEventListener('resize', onResize);

    // ---- instance API
    instance = {
      version: VERSION,
      setImage: function (side, fileOrSource) {
        if (!sides[side]) return Promise.reject(new Error('bad-side'));
        return ensureCV().then(function () {
          return loadBitmap(fileOrSource, opts.maxSourceSide);
        }).then(function (canvas) {
          var s = sides[side];
          s.source = canvas;
          s.fileName = (fileOrSource && fileOrSource.name) || '';
          s.rotation = 0;
          s.deskew = 0;
          var det = detectQuad(cvRef, canvas, opts);
          s.quad = det.quad;
          s.method = det.method;
          s.score = det.score;
          drawThumb(side);
          return applySide(side).then(function () {
            openEditor(side);
            return { quad: s.quad, score: det.score, method: det.method, rotation: s.deskew };
          });
        }).catch(function (err) {
          var nm = (fileOrSource && fileOrSource.name) || '';
          var ty = (fileOrSource && fileOrSource.type) || '';
          setStatus((/hei[cf]/i.test(ty) || /\.(heic|heif)$/i.test(nm)) ? L.heicError : L.imageError);
          if (typeof opts.onError === 'function') { try { opts.onError(err); } catch (e) {} }
          throw err;
        });
      },
      detect: function (side) {
        side = side || active;
        var s = sides[side];
        if (!s || !s.source) return Promise.resolve(null);
        return ensureCV().then(function () {
          setStatus(L.detecting);
          var det = detectQuad(cvRef, s.source, opts);
          s.quad = det.quad; s.method = det.method; s.score = det.score;
          drawOverlay();
          return applySide(side).then(function () { return det; });
        });
      },
      setQuad: function (side, quad) {
        var s = sides[side];
        if (!s) return Promise.reject(new Error('bad-side'));
        s.quad = orderQuad(quad.map(function (p) { return { x: p.x, y: p.y }; }));
        s.method = 'manual';
        if (active === side) drawOverlay();
        return applySide(side);
      },
      setRotation: function (side, deg) {
        var s = sides[side];
        if (!s) return Promise.reject(new Error('bad-side'));
        s.rotation = Number(deg) || 0;
        if (active === side) { rot.value = String(s.rotation); ui.rotOut.textContent = s.rotation.toFixed(1) + '°'; }
        return applySide(side);
      },
      apply: function (side) { return applySide(side || active); },
      edit: function (side) { openEditor(side); },
      getCardCanvas: function (side) { return sides[side] ? sides[side].card : null; },
      getPageCanvas: function () { return pageCanvas.width ? pageCanvas : null; },
      getState: function () {
        return {
          front: sides.front.card ? { rotation: sides.front.deskew, method: sides.front.method, score: sides.front.score } : null,
          back: sides.back.card ? { rotation: sides.back.deskew, method: sides.back.method, score: sides.back.score } : null,
          hasPage: !!pageCanvas.width
        };
      },
      exportPdf: function () {
        if (!pageCanvas.width) return Promise.reject(new Error('no-page'));
        setStatus(L.working);
        return toPdf(pageCanvas, { page: opts.page, pdf: opts.pdf }).then(function (blob) {
          setStatus(L.ready);
          return blob;
        }).catch(function (err) {
          setStatus(L.pdfError);
          throw err;
        });
      },
      downloadPdf: function () {
        return instance.exportPdf().then(function (blob) {
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url;
          a.download = (opts.pdf && opts.pdf.fileName) || 'id-card.pdf';
          document.body.appendChild(a);
          a.click();
          setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 20000);
          return blob;
        }).catch(function (err) {
          if (typeof opts.onError === 'function') { try { opts.onError(err); } catch (e) {} }
        });
      },
      clear: function (side) {
        var s = sides[side];
        if (!s) return;
        sides[side] = newSide();
        var slot = ui.slots[side];
        slot.box.classList.remove('has-image');
        slot.badge.hidden = true;
        slot.badge.textContent = '';
        if (active === side) { active = null; ui.editor.hidden = true; }
        recompose();
      },
      reset: function () { instance.clear('front'); instance.clear('back'); lastPdf = null; },
      loadOpenCV: function () { return ensureCV(); },
      destroy: function () {
        destroyed = true;
        window.removeEventListener('resize', onResize);
        rootEl.innerHTML = '';
        rootEl.classList.remove('cp');
      }
    };

    if (opts.preload) { ensureCV().catch(function () {}); }
    return instance;
  }

  // ---------------------------------------------------------------- headless processor
  function processor(options) {
    var opts = merge(DEFAULTS, options || {});
    var cvRef = null;
    function ready() {
      if (cvRef) return Promise.resolve(cvRef);
      return loadOpenCV(opts.opencvSrc).then(function (cv) { cvRef = cv; return cv; });
    }
    return ready().then(function () {
      return {
        cv: function () { return cvRef; },
        detect: function (canvas) { return detectQuad(cvRef, canvas, opts); },
        warp: function (canvas, quad) { return warpCard(cvRef, canvas, quad, opts); },
        load: function (source) { return loadBitmap(source, opts.maxSourceSide); },
        compose: function (front, back) {
          return composeA4(front, back, { page: opts.page, pdf: opts.pdf, cardAspect: opts.cardAspect });
        },
        toPdf: function (page) { return toPdf(page, { page: opts.page, pdf: opts.pdf }); },
        options: opts
      };
    });
  }

  return {
    version: VERSION,
    mount: mount,
    processor: processor,
    loadOpenCV: loadOpenCV,
    detectQuad: detectQuad,
    warpCard: warpCard,
    composeA4: composeA4,
    toPdf: toPdf,
    orderQuad: orderQuad,
    insetQuad: insetQuad,
    labels: LABELS_AR
  };
}));

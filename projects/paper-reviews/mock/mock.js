/*
 * MOCK, step by step: the interactive parts of the page.
 *
 *  1. derivative-vs-integral demo          (#w-deriv)
 *  2. occupation kernel explorer           (#w-occ)
 *  3. the MOCK lab: learn a 2-D vector field from noisy snapshots, in the browser   (#lab-base)
 *  4. cost-of-solving chart                (#w-cost)
 *  5. results chart, transcribed from Table 2 of the paper   (#w-res)
 *  + a decorative learned flow behind the title (#hero-flow)
 *
 * Everything is plain JavaScript with no libraries. The numerical core (kernels, Cholesky, MOCK fit and
 * evaluation) sits between the <core> markers and is what the "This page's code" tab shows.
 */
(function () {
  'use strict';
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var V = function (n) { return window.cssVar ? window.cssVar(n) : '#888'; };

  // ---------------------------------------------------------------- utilities
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function gaussRng(rand) {
    var spare = null;
    return function () {
      if (spare !== null) { var s = spare; spare = null; return s; }
      var u = 0, v = 0; while (u === 0) u = rand(); v = rand();
      var r = Math.sqrt(-2 * Math.log(u)); spare = r * Math.sin(2 * Math.PI * v); return r * Math.cos(2 * Math.PI * v);
    };
  }
  function $(id) { return document.getElementById(id); }
  function fmt(x, p) {
    if (!isFinite(x)) return '–';
    var a = Math.abs(x);
    if (a !== 0 && (a < 1e-3 || a >= 1e5)) return x.toExponential(p === undefined ? 1 : p);
    return x.toFixed(p === undefined ? (a < 1 ? 3 : a < 10 ? 2 : 1) : p);
  }
  function rgbTriplet(name) { return V(name).split(',').map(function (s) { return parseFloat(s); }); }
  function hexToRgb(h) {
    h = h.replace('#', ''); if (h.length === 3) h = h.replace(/./g, '$&$&');
    var n = parseInt(h, 16); return [n >> 16 & 255, n >> 8 & 255, n & 255];
  }
  function alpha(color, a) { var c = hexToRgb(color); return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')'; }

  // Canvas whose drawing buffer follows its CSS width (height = width * aspect) and redraws on resize/theme.
  function surface(canvas, aspect, draw) {
    var st = { canvas: canvas, ctx: canvas.getContext('2d'), W: 0, H: 0, dpr: 1, aspect: aspect };
    st.resize = function () {
      var w = Math.round(canvas.parentNode.clientWidth);
      if (!w || w === st.W) return;
      var h = Math.round(w * (typeof st.aspect === 'function' ? st.aspect(w) : st.aspect));
      st.dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(w * st.dpr); canvas.height = Math.round(h * st.dpr);
      canvas.style.height = h + 'px'; st.W = w; st.H = h;
      st.ctx.setTransform(st.dpr, 0, 0, st.dpr, 0, 0);
      draw();
    };
    if ('ResizeObserver' in window) new ResizeObserver(function () { st.resize(); }).observe(canvas.parentNode);
    else window.addEventListener('resize', st.resize);
    document.addEventListener('themechange', function () { if (st.W) draw(); });
    Promise.resolve().then(st.resize);   // after the caller has stored the returned object
    return st;
  }
  function onVisible(el, cb) {
    if (!('IntersectionObserver' in window)) { cb(true); return; }
    new IntersectionObserver(function (es) { es.forEach(function (e) { cb(e.isIntersecting); }); }, { rootMargin: '100px' }).observe(el);
  }
  function arrow(ctx, x, y, dx, dy, head) {
    var L = Math.hypot(dx, dy); if (L < 0.5) return;
    ctx.moveTo(x, y); ctx.lineTo(x + dx, y + dy);
    var ux = dx / L, uy = dy / L, h = Math.min(head, L * 0.45);
    ctx.moveTo(x + dx, y + dy); ctx.lineTo(x + dx - h * (ux * 0.866 - uy * 0.5), y + dy - h * (uy * 0.866 + ux * 0.5));
    ctx.moveTo(x + dx, y + dy); ctx.lineTo(x + dx - h * (ux * 0.866 + uy * 0.5), y + dy - h * (uy * 0.866 - ux * 0.5));
  }
  // heat color between the page color and a highlight color, t in [0,1]
  function heatFn(hiRgb) {
    var lo = rgbTriplet('--heat-lo');
    return function (t) {
      t = Math.max(0, Math.min(1, t)); t = Math.pow(t, 0.75);
      return [lo[0] + (hiRgb[0] - lo[0]) * t, lo[1] + (hiRgb[1] - lo[1]) * t, lo[2] + (hiRgb[2] - lo[2]) * t];
    };
  }
  function paintGrid(ctx, x0, y0, w, h, nx, ny, values, vmax, color) {
    // values[j*nx+i], j=0 is the TOP row
    var off = document.createElement('canvas'); off.width = nx; off.height = ny;
    var octx = off.getContext('2d'), img = octx.createImageData(nx, ny);
    for (var k = 0; k < nx * ny; k++) {
      var c = color(vmax > 0 ? values[k] / vmax : 0);
      img.data[4 * k] = c[0]; img.data[4 * k + 1] = c[1]; img.data[4 * k + 2] = c[2]; img.data[4 * k + 3] = 255;
    }
    octx.putImageData(img, 0, 0);
    ctx.save(); ctx.imageSmoothingEnabled = true; ctx.drawImage(off, x0, y0, w, h); ctx.restore();
  }

  // ================================================================ <core>
  // Scalar kernels of the paper (appendix C.2), written in terms of the squared distance r2.
  var KERNELS = {
    gaussian: function (r2, s) { return Math.exp(-r2 / (2 * s * s)); },
    laplace: function (r2, s) { return Math.exp(-Math.sqrt(r2) / s); },
    matern: function (r2, s) {          // Matérn "C10" (nu = 11/2), paper eq. 48
      var u = Math.sqrt(r2) / s;
      return Math.exp(-u) * (((((u + 15) * u + 105) * u + 420) * u + 945) * u + 945) / 945;
    }
  };

  // Divergence-free 2x2 kernel K = (-Laplacian I + grad grad^T) phi, with a Gaussian phi, as a function of
  // dx = x - y. Every column is divergence-free in x. (The paper uses a Matérn phi; the construction is the same.)
  // Written out for d = 2 and scaled by sigma^2 (a constant factor, absorbed by lambda):
  //   K = phi * [[1 - dy^2/s^2,  dx dy/s^2], [dx dy/s^2,  1 - dx^2/s^2]]
  function divFreeK(dx, dy, s, out) {
    var s2 = s * s, p = Math.exp(-(dx * dx + dy * dy) / (2 * s2));
    out[0] = p * (1 - dy * dy / s2); out[1] = p * dx * dy / s2; out[2] = out[1]; out[3] = p * (1 - dx * dx / s2);
  }

  // In-place Cholesky factorization of the symmetric positive definite n x n matrix A (row-major, lower part used).
  function cholesky(A, n) {
    for (var j = 0; j < n; j++) {
      var jj = j * n, s = A[jj + j];
      for (var k = 0; k < j; k++) s -= A[jj + k] * A[jj + k];
      if (!(s > 0)) return false;
      var d = Math.sqrt(s); A[jj + j] = d;
      for (var i = j + 1; i < n; i++) {
        var ii = i * n, t = A[ii + j];
        for (var k2 = 0; k2 < j; k2++) t -= A[ii + k2] * A[jj + k2];
        A[ii + j] = t / d;
      }
    }
    return true;
  }
  // Solve (L L^T) X = B for m right-hand sides at once (B is n x m, row-major, overwritten by X).
  function cholSolve(L, n, B, m) {
    var i, k, c, s;
    for (i = 0; i < n; i++) for (c = 0; c < m; c++) {
      s = B[i * m + c]; for (k = 0; k < i; k++) s -= L[i * n + k] * B[k * m + c]; B[i * m + c] = s / L[i * n + i];
    }
    for (i = n - 1; i >= 0; i--) for (c = 0; c < m; c++) {
      s = B[i * m + c]; for (k = i + 1; k < n; k++) s -= L[k * n + i] * B[k * m + c]; B[i * m + c] = s / L[i * n + i];
    }
    return B;
  }
  function factorWithJitter(A, n) {
    var copy = Float64Array.from(A), jitter = 0, tr = 0;
    for (var i = 0; i < n; i++) tr += A[i * n + i];
    for (var tries = 0; tries < 8; tries++) {
      if (cholesky(A, n)) return jitter;
      jitter = jitter ? jitter * 100 : 1e-12 * tr / n;
      A.set(copy); for (var j = 0; j < n; j++) A[j * n + j] += jitter;
    }
    throw new Error('matrix is not positive definite');
  }

  /*
   * MOCK (Algorithm 1 of the paper) for 2-D states.
   *   segs: { a: Float64Array(2N), b: Float64Array(2N), T: Float64Array(N) }  start points, end points, time steps
   *   opt:  { kernel: 'gaussian'|'laplace'|'matern'|'divfree'|'rff', sigma, lambda, q, seed }
   * Returns { f(x, y) -> [u, v], N, system: 'N x N' description }.
   */
  function mockFit(segs, opt) {
    var a = segs.a, b = segs.b, T = segs.T, N = T.length, s = opt.sigma, lamN = opt.lambda * N;
    var i, j;
    var delta = new Float64Array(2 * N);                       // delta_i = z1_i - z0_i  (Algorithm 1, line 1)
    for (i = 0; i < 2 * N; i++) delta[i] = b[i] - a[i];

    if (opt.kernel === 'rff') {
      // Explicit kernel k(x,y) = phi(x).phi(y) with q random Fourier features: solve a q x q system instead.
      var q = opt.q, rnd = mulberry32(opt.seed || 7), g = gaussRng(rnd);
      var W = new Float64Array(2 * q), beta = new Float64Array(q), sc = Math.sqrt(2 / q);
      for (j = 0; j < q; j++) { W[2 * j] = g(); W[2 * j + 1] = g(); beta[j] = 2 * Math.PI * rnd(); }
      var feat = function (x, y, out) {
        for (var k = 0; k < q; k++) out[k] = sc * Math.cos((W[2 * k] * x + W[2 * k + 1] * y) / s + beta[k]);
        return out;
      };
      var Phi = new Float64Array(N * q), fa = new Float64Array(q), fb = new Float64Array(q);
      for (i = 0; i < N; i++) {                                  // Phi_i = (T_i/2)(phi(z0_i) + phi(z1_i))  (eq. 26)
        feat(a[2 * i], a[2 * i + 1], fa); feat(b[2 * i], b[2 * i + 1], fb);
        for (j = 0; j < q; j++) Phi[i * q + j] = T[i] / 2 * (fa[j] + fb[j]);
      }
      var A = new Float64Array(q * q), R = new Float64Array(q * 2);
      for (i = 0; i < N; i++) {
        var row = i * q;
        for (j = 0; j < q; j++) {
          var pj = Phi[row + j]; if (pj === 0) continue;
          R[2 * j] += pj * delta[2 * i]; R[2 * j + 1] += pj * delta[2 * i + 1];
          for (var k = 0; k <= j; k++) A[j * q + k] += pj * Phi[row + k];
        }
      }
      for (j = 0; j < q; j++) A[j * q + j] += lamN;              // (Phi^T Phi + lambda N I) W = Phi^T delta
      factorWithJitter(A, q); cholSolve(A, q, R, 2);
      var buf = new Float64Array(q);
      return {
        N: N, system: q + ' × ' + q + ' (q features)', unknowns: 2 * q,
        f: function (x, y) {
          feat(x, y, buf); var u = 0, v = 0;
          for (var k = 0; k < q; k++) { u += buf[k] * R[2 * k]; v += buf[k] * R[2 * k + 1]; }
          return [u, v];
        }
      };
    }

    if (opt.kernel === 'divfree') {
      // Matrix-valued kernel: the full (2N x 2N) system of eq. 24, block (i,j) = double trapezoid of K (eq. 27).
      var n2 = 2 * N, M = new Float64Array(n2 * n2), K = [0, 0, 0, 0], acc = [0, 0, 0, 0];
      var P = [a, b];
      for (i = 0; i < N; i++) for (j = 0; j <= i; j++) {
        acc[0] = acc[1] = acc[2] = acc[3] = 0;
        for (var pi = 0; pi < 2; pi++) for (var pj2 = 0; pj2 < 2; pj2++) {
          divFreeK(P[pi][2 * i] - P[pj2][2 * j], P[pi][2 * i + 1] - P[pj2][2 * j + 1], s, K);
          acc[0] += K[0]; acc[1] += K[1]; acc[2] += K[2]; acc[3] += K[3];
        }
        var w = T[i] * T[j] / 4;
        M[(2 * i) * n2 + 2 * j] = w * acc[0]; M[(2 * i) * n2 + 2 * j + 1] = w * acc[1];
        M[(2 * i + 1) * n2 + 2 * j] = w * acc[2]; M[(2 * i + 1) * n2 + 2 * j + 1] = w * acc[3];
        if (i !== j) {                                           // symmetric: block (j,i) = block (i,j)^T
          M[(2 * j) * n2 + 2 * i] = w * acc[0]; M[(2 * j + 1) * n2 + 2 * i] = w * acc[1];
          M[(2 * j) * n2 + 2 * i + 1] = w * acc[2]; M[(2 * j + 1) * n2 + 2 * i + 1] = w * acc[3];
        }
      }
      for (i = 0; i < n2; i++) M[i * n2 + i] += lamN;
      factorWithJitter(M, n2);
      var alphaD = cholSolve(M, n2, Float64Array.from(delta), 1), K2 = [0, 0, 0, 0];
      return {
        N: N, system: n2 + ' × ' + n2 + ' (2N × 2N)', unknowns: n2,
        f: function (x, y) {                                     // f(y) = sum_i (T_i/2)(K(y,z0_i)+K(y,z1_i)) alpha_i
          var u = 0, v = 0;
          for (var k = 0; k < N; k++) {
            var h = T[k] / 2, a0 = alphaD[2 * k], a1 = alphaD[2 * k + 1];
            divFreeK(x - a[2 * k], y - a[2 * k + 1], s, K2);
            u += h * (K2[0] * a0 + K2[1] * a1); v += h * (K2[2] * a0 + K2[3] * a1);
            divFreeK(x - b[2 * k], y - b[2 * k + 1], s, K2);
            u += h * (K2[0] * a0 + K2[1] * a1); v += h * (K2[2] * a0 + K2[3] * a1);
          }
          return [u, v];
        }
      };
    }

    // I-separable kernel K = k I: one N x N matrix G, and the two state dimensions are two right-hand sides.
    var kf = KERNELS[opt.kernel], G = new Float64Array(N * N);
    for (i = 0; i < N; i++) {
      var ax = a[2 * i], ay = a[2 * i + 1], bx = b[2 * i], by = b[2 * i + 1];
      for (j = 0; j <= i; j++) {
        var cx = a[2 * j], cy = a[2 * j + 1], ex = b[2 * j], ey = b[2 * j + 1], dx, dy;
        var sum = 0;
        dx = ax - cx; dy = ay - cy; sum += kf(dx * dx + dy * dy, s);   // k(z0_i, z0_j)
        dx = ax - ex; dy = ay - ey; sum += kf(dx * dx + dy * dy, s);   // k(z0_i, z1_j)
        dx = bx - cx; dy = by - cy; sum += kf(dx * dx + dy * dy, s);   // k(z1_i, z0_j)
        dx = bx - ex; dy = by - ey; sum += kf(dx * dx + dy * dy, s);   // k(z1_i, z1_j)
        G[i * N + j] = T[i] * T[j] / 4 * sum;                        // eq. 27
      }
      G[i * N + i] += lamN;                                          // (G + lambda N I)
    }
    factorWithJitter(G, N);                                          // factor ONCE ...
    var alpha = cholSolve(G, N, Float64Array.from(delta), 2);        // ... and reuse it for every dimension
    return {
      N: N, system: N + ' × ' + N + ', 2 right-hand sides', unknowns: 2 * N,
      f: function (x, y) {                                           // Algorithm 2, line 3
        var u = 0, v = 0;
        for (var k = 0; k < N; k++) {
          var dx1 = x - a[2 * k], dy1 = y - a[2 * k + 1], dx2 = x - b[2 * k], dy2 = y - b[2 * k + 1];
          var wk = T[k] / 2 * (kf(dx1 * dx1 + dy1 * dy1, s) + kf(dx2 * dx2 + dy2 * dy2, s));
          u += wk * alpha[2 * k]; v += wk * alpha[2 * k + 1];
        }
        return [u, v];
      }
    };
  }
  // ================================================================ </core>

  // RK4 step for a 2-D field f(x, y) -> [u, v]
  function rk4(f, x, y, h) {
    var k1 = f(x, y), k2 = f(x + h / 2 * k1[0], y + h / 2 * k1[1]);
    var k3 = f(x + h / 2 * k2[0], y + h / 2 * k2[1]), k4 = f(x + h * k3[0], y + h * k3[1]);
    return [x + h / 6 * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]), y + h / 6 * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1])];
  }

  // ---------------------------------------------------------------- systems for the lab
  var SYSTEMS = {
    vdp: { name: 'Van der Pol oscillator', f: function (x, y) { return [y, (1 - x * x) * y - x]; },
      box: [-3.2, 3.2, -4.4, 4.4], ic: [-3, 3, -3, 3], dt: 0.2, m: 31, sigma: 0.7, lam: -8,
      note: 'ẋ = y,  ẏ = (1 − x²) y − x.  Every orbit spirals onto one limit cycle.' },
    pendulum: { name: 'Pendulum (conservative)', f: function (x, y) { return [y, -9.8 * Math.sin(x)]; },
      box: [-3.6, 3.6, -7.6, 7.6], ic: [-2.4, 2.4, -3, 3], dt: 0.1, m: 31, sigma: 0.8, lam: -8,
      note: 'ẋ = y,  ẏ = −9.8 sin x  (paper eq. 32 with ℓ = 1, g = 9.8). Divergence-free: try the divergence-free kernel.' },
    duffing: { name: 'Damped Duffing oscillator', f: function (x, y) { return [y, x - x * x * x - 0.25 * y]; },
      box: [-2.3, 2.3, -2.3, 2.3], ic: [-2, 2, -1.6, 1.6], dt: 0.25, m: 31, sigma: 0.7, lam: -8,
      note: 'ẋ = y,  ẏ = x − x³ − 0.25 y.  Two wells; orbits settle into one of them.' },
    fhn: { name: 'FitzHugh–Nagumo neuron', f: function (v, w) { return [v - v * v * v / 3 - w + 0.5, (v + 0.7 - 0.8 * w) / 12.5]; },
      box: [-2.6, 2.6, -1.0, 2.4], ic: [-2.4, 2.4, -0.8, 2.0], dt: 1.0, m: 31, sigma: 0.9, lam: -6,
      note: 'v̇ = v − v³/3 − w + I,  τẇ = v + a − b w  (paper eq. 34–35; a = 0.7, b = 0.8, τ = 12.5, I = 0.5). A fast–slow relaxation oscillator.' },
    lv: { name: 'Lotka–Volterra predator–prey', f: function (x, y) { return [x * (1.1 - 0.6 * y), y * (0.5 * x - 0.8)]; },
      box: [0, 5, 0, 4.4], ic: [0.6, 3.2, 0.6, 3.2], dt: 0.3, m: 31, sigma: 0.5, lam: -7,
      note: 'ẋ = x (1.1 − 0.6 y),  ẏ = y (0.5 x − 0.8).  Closed orbits around (1.6, 1.83).' },
    spiral: { name: 'Linear spiral sink', f: function (x, y) { return [-0.15 * x - y, x - 0.15 * y]; },
      box: [-3.2, 3.2, -3.2, 3.2], ic: [-3, 3, -3, 3], dt: 0.2, m: 31, sigma: 1.0, lam: -6,
      note: 'ẋ = −0.15 x − y,  ẏ = x − 0.15 y.  The easiest case: a linear field.' }
  };

  function simulate(sys, n, m, dt, noisePct, seed) {
    var rnd = mulberry32(seed), g = gaussRng(rnd), out = [];
    var sx = (sys.box[1] - sys.box[0]) / 2 * noisePct / 100, sy = (sys.box[3] - sys.box[2]) / 2 * noisePct / 100;
    var sub = 10, h = dt / sub;
    for (var t = 0; t < n; t++) {
      var x = sys.ic[0] + (sys.ic[1] - sys.ic[0]) * rnd(), y = sys.ic[2] + (sys.ic[3] - sys.ic[2]) * rnd();
      var clean = [[x, y]];
      for (var k = 1; k < m; k++) { for (var s = 0; s < sub; s++) { var p = rk4(sys.f, x, y, h); x = p[0]; y = p[1]; } clean.push([x, y]); }
      var noisy = clean.map(function (p) { return [p[0] + sx * g(), p[1] + sy * g()]; });
      out.push({ clean: clean, noisy: noisy });
    }
    return out;
  }

  // ---------------------------------------------------------------- hero: a flow learned by MOCK at page load
  (function hero() {
    var cv = $('hero-flow'); if (!cv) return;
    var sys = SYSTEMS.vdp, cx = 0, cy = 0, sxn = 3.2, syn = 4.4;
    var data = simulate(sys, 10, 16, 0.2, 1, 11), segs = toSegments(data, 'noisy', cx, cy, sxn, syn, 0.2);
    var model = mockFit(segs, { kernel: 'gaussian', sigma: 0.4, lambda: 1e-6 });
    var gridN = 40, F = new Float32Array(gridN * gridN * 2);
    for (var j = 0; j < gridN; j++) for (var i = 0; i < gridN; i++) {
      var v = model.f(-1 + 2 * (i + 0.5) / gridN, -1 + 2 * (j + 0.5) / gridN);
      F[2 * (j * gridN + i)] = v[0]; F[2 * (j * gridN + i) + 1] = v[1];
    }
    var parts = [], rnd = mulberry32(3), st, running = false, visible = true;
    for (var p = 0; p < 260; p++) parts.push([rnd() * 2 - 1, rnd() * 2 - 1, (rnd() * 120) | 0]);
    st = surface(cv, function () { return cv.parentNode.clientHeight / Math.max(1, cv.parentNode.clientWidth); }, function () { st && st.ctx.clearRect(0, 0, st.W, st.H); });
    function sample(x, y) {
      var gx = (x + 1) / 2 * gridN - 0.5, gy = (y + 1) / 2 * gridN - 0.5;
      var i0 = Math.max(0, Math.min(gridN - 2, Math.floor(gx))), j0 = Math.max(0, Math.min(gridN - 2, Math.floor(gy)));
      var fx = Math.max(0, Math.min(1, gx - i0)), fy = Math.max(0, Math.min(1, gy - j0)), r = [0, 0];
      for (var c = 0; c < 2; c++) {
        var v00 = F[2 * (j0 * gridN + i0) + c], v10 = F[2 * (j0 * gridN + i0 + 1) + c];
        var v01 = F[2 * ((j0 + 1) * gridN + i0) + c], v11 = F[2 * ((j0 + 1) * gridN + i0 + 1) + c];
        r[c] = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
      }
      return r;
    }
    function frame() {
      if (!running) return;
      var ctx = st.ctx, W = st.W, H = st.H;
      ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = 'rgba(0,0,0,0.06)'; ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'source-over'; ctx.strokeStyle = alpha(V('--accent'), 0.55); ctx.lineWidth = 1.2;
      ctx.beginPath();
      var asp = W / Math.max(H, 1);
      parts.forEach(function (q) {
        var v = sample(q[0], q[1]), nx = q[0] + v[0] * 0.012, ny = q[1] + v[1] * 0.012;
        ctx.moveTo((q[0] * 0.5 / asp * 1.6 + 0.72) * W, (0.5 - q[1] * 0.42) * H);
        ctx.lineTo((nx * 0.5 / asp * 1.6 + 0.72) * W, (0.5 - ny * 0.42) * H);
        q[0] = nx; q[1] = ny;
        if (--q[2] < 0 || Math.abs(nx) > 1.1 || Math.abs(ny) > 1.1) { q[0] = rnd() * 2 - 1; q[1] = rnd() * 2 - 1; q[2] = 80 + (rnd() * 80) | 0; }
      });
      ctx.stroke();
      requestAnimationFrame(frame);
    }
    if (reduceMotion) return;
    onVisible(cv, function (vis) { visible = vis; if (vis && !running) { running = true; requestAnimationFrame(frame); } else if (!vis) running = false; });
  })();

  // Segments in normalized coordinates: x~ = (x - c)/s per axis. Dynamics of x~ are diag(1/s) f, which keeps
  // a divergence-free field divergence-free, so learning in these coordinates loses nothing.
  function toSegments(trajs, which, cx, cy, sx, sy, dt) {
    var N = 0; trajs.forEach(function (t) { N += t[which].length - 1; });
    var a = new Float64Array(2 * N), b = new Float64Array(2 * N), T = new Float64Array(N), k = 0;
    trajs.forEach(function (t) {
      var z = t[which];
      for (var i = 0; i + 1 < z.length; i++, k++) {
        a[2 * k] = (z[i][0] - cx) / sx; a[2 * k + 1] = (z[i][1] - cy) / sy;
        b[2 * k] = (z[i + 1][0] - cx) / sx; b[2 * k + 1] = (z[i + 1][1] - cy) / sy;
        T[k] = dt;
      }
    });
    return { a: a, b: b, T: T };
  }

  // ---------------------------------------------------------------- 1. derivative vs integral
  (function derivDemo() {
    var cv = $('w-deriv'); if (!cv) return;
    var hS = $('d-h'), nS = $('d-noise'), LS = $('d-L'), seedB = $('d-reseed');
    var x = function (t) { return Math.sin(t) + 0.45 * Math.sin(2.7 * t + 1); };
    var dx = function (t) { return Math.cos(t) + 0.45 * 2.7 * Math.cos(2.7 * t + 1); };
    var seed = 5, st;
    function draw() {
      var ctx = st.ctx, W = st.W, H = st.H, h = +hS.value, sig = +nS.value, L = +LS.value;
      $('d-h-o').textContent = h.toFixed(2); $('d-noise-o').textContent = sig.toFixed(3); $('d-L-o').textContent = L;
      var Tend = 12, n = Math.floor(Tend / h) + 1, g = gaussRng(mulberry32(seed)), t = [], z = [];
      for (var k = 0; k < n; k++) { t.push(k * h); z.push(x(k * h) + sig * g()); }
      // residuals of the two "equations" that a learner would fit
      var rE = [], rT = [];
      for (k = 0; k + 1 < n; k++) rE.push([t[k], (z[k + 1] - z[k]) / h - dx(t[k])]);
      for (k = 0; k + L < n; k += L) {
        var avg = 0; for (var j = 0; j < L; j++) avg += (dx(t[k + j]) + dx(t[k + j + 1])) / 2;
        rT.push([t[k] + L * h / 2, (z[k + L] - z[k]) / (L * h) - avg / L]);
      }
      var rms = function (r) { var s = 0; r.forEach(function (p) { s += p[1] * p[1]; }); return Math.sqrt(s / Math.max(1, r.length)); };
      $('d-rE').textContent = fmt(rms(rE), 3); $('d-rT').textContent = fmt(rms(rT), 3);

      ctx.clearRect(0, 0, W, H);
      var pad = 36, top = { y0: 14, y1: H * 0.44 }, bot = { y0: H * 0.54, y1: H - 22 };
      var X = function (tt) { return pad + (W - pad - 12) * tt / Tend; };
      var Y1 = function (v) { return top.y0 + (top.y1 - top.y0) * (1 - (v + 1.8) / 3.6); };
      var rmax = Math.max(0.25, Math.min(6, 1.2 * Math.max(rms(rE), rms(rT)) * 2.5));
      var Y2 = function (v) { return (bot.y0 + bot.y1) / 2 - (bot.y1 - bot.y0) / 2 * Math.max(-1, Math.min(1, v / rmax)); };
      ctx.font = '12px system-ui'; ctx.fillStyle = V('--text-2');
      ctx.fillText('x(t) and noisy snapshots', pad, top.y0 + 2);
      ctx.fillText('residual of each equation  (scale ±' + fmt(rmax, 2) + ')', pad, bot.y0 - 6);
      ctx.strokeStyle = V('--grid'); ctx.lineWidth = 1; ctx.beginPath();
      ctx.moveTo(pad, Y1(0)); ctx.lineTo(W - 12, Y1(0)); ctx.moveTo(pad, Y2(0)); ctx.lineTo(W - 12, Y2(0)); ctx.stroke();
      ctx.strokeStyle = V('--truth'); ctx.lineWidth = 1.6; ctx.beginPath();
      for (var p = 0; p <= 400; p++) { var tt = Tend * p / 400; if (p) ctx.lineTo(X(tt), Y1(x(tt))); else ctx.moveTo(X(tt), Y1(x(tt))); }
      ctx.stroke();
      ctx.fillStyle = V('--data');
      for (k = 0; k < n; k++) { ctx.beginPath(); ctx.arc(X(t[k]), Y1(z[k]), 2.6, 0, 7); ctx.fill(); }
      // windows of the integral form
      ctx.fillStyle = alpha(V('--accent'), 0.08);
      for (k = 0; k + L < n; k += 2 * L) ctx.fillRect(X(t[k]), top.y0 + 8, X(t[k + L]) - X(t[k]), top.y1 - top.y0 - 8);
      ctx.fillStyle = V('--data');
      rE.forEach(function (r) { ctx.beginPath(); ctx.arc(X(r[0]), Y2(r[1]), 2.4, 0, 7); ctx.fill(); });
      ctx.fillStyle = V('--accent');
      rT.forEach(function (r) { ctx.fillRect(X(r[0]) - 3, Y2(r[1]) - 3, 6, 6); });
    }
    st = surface(cv, 0.62, draw);
    [hS, nS, LS].forEach(function (el) { el.addEventListener('input', draw); });
    seedB.addEventListener('click', function () { seed++; draw(); });
  })();

  // ---------------------------------------------------------------- 2. occupation kernel explorer
  (function occDemo() {
    var cv = $('w-occ'); if (!cv) return;
    var kSel = $('o-kernel'), sS = $('o-sigma'), thS = $('o-theta'), arrows = $('o-arrows');
    var XR = 4, YR = 3, K = 200, curve = null, drawing = null, st, mode = 'arc';
    var PRESETS = {
      arc: function (t) { var a = Math.PI * (0.1 + 0.95 * t); return [2.3 * Math.cos(a), 2.0 * Math.sin(a) - 0.9]; },
      loop: function (t) { var a = 2 * Math.PI * t; return [1.8 * Math.cos(a), 1.8 * Math.sin(a)]; },
      line: function (t) { return [-3.2 + 6.4 * t, -1.2 + 2.4 * t]; },
      slowfast: function (t) { var u = Math.pow(t, 2.6); return [-3.2 + 6.4 * u, 1.4 * Math.sin(2.2 * u * Math.PI)]; },
      spiral: function (t) { var r = 0.3 + 2.3 * t, a = 4.2 * Math.PI * t; return [r * Math.cos(a), r * Math.sin(a) * 0.95]; }
    };
    function setPreset(name) {
      mode = name; var f = PRESETS[name], pts = [];
      for (var k = 0; k < K; k++) pts.push(f(k / (K - 1)));
      curve = { pts: pts, T: 1 };
      draw();
    }
    function weights(c) { var w = [], h = c.T / (c.pts.length - 1); for (var k = 0; k < c.pts.length; k++) w.push(h * (k === 0 || k === c.pts.length - 1 ? 0.5 : 1)); return w; }
    function draw() {
      var ctx = st.ctx, W = st.W, H = st.H, s = +sS.value, th = +thS.value * Math.PI / 180, kern = kSel.value;
      $('o-sigma-o').textContent = s.toFixed(2); $('o-theta-o').textContent = (+thS.value) + '°';
      var vx = Math.cos(th), vy = Math.sin(th);
      ctx.clearRect(0, 0, W, H);
      var toPx = function (x, y) { return [(x + XR) / (2 * XR) * W, (YR - y) / (2 * YR) * H]; };
      if (!curve) return;
      var pts = curve.pts, w = weights(curve), nx = 120, ny = 90, vals = new Float32Array(nx * ny), vmax = 0, KK = [0, 0, 0, 0];
      var kf = KERNELS[kern === 'divfree' ? 'gaussian' : kern];
      var vecField = function (x, y) {
        if (kern === 'divfree') {
          var u = 0, v = 0;
          for (var k = 0; k < pts.length; k++) { divFreeK(x - pts[k][0], y - pts[k][1], s, KK); u += w[k] * (KK[0] * vx + KK[1] * vy); v += w[k] * (KK[2] * vx + KK[3] * vy); }
          return [u, v];
        }
        var hsum = 0;
        for (var k2 = 0; k2 < pts.length; k2++) { var dx = x - pts[k2][0], dy = y - pts[k2][1]; hsum += w[k2] * kf(dx * dx + dy * dy, s); }
        return [hsum * vx, hsum * vy, hsum];
      };
      for (var j = 0; j < ny; j++) for (var i = 0; i < nx; i++) {
        var x = -XR + 2 * XR * (i + 0.5) / nx, y = YR - 2 * YR * (j + 0.5) / ny, f = vecField(x, y);
        var val = kern === 'divfree' ? Math.hypot(f[0], f[1]) : f[2];
        vals[j * nx + i] = val; if (val > vmax) vmax = val;
      }
      paintGrid(ctx, 0, 0, W, H, nx, ny, vals, vmax, heatFn(hexToRgb(V('--accent'))));
      if (arrows.checked) {
        var ax = 22, ay = Math.round(22 * H / W), cell = W / ax, field = [], fmax = 0;
        for (j = 0; j < ay; j++) for (i = 0; i < ax; i++) {
          var X = -XR + 2 * XR * (i + 0.5) / ax, Y = YR - 2 * YR * (j + 0.5) / ay, F = vecField(X, Y);
          field.push([X, Y, F[0], F[1]]); fmax = Math.max(fmax, Math.hypot(F[0], F[1]));
        }
        ctx.strokeStyle = V('--text'); ctx.globalAlpha = 0.75; ctx.lineWidth = 1.1; ctx.beginPath();
        field.forEach(function (q) {
          var m = Math.hypot(q[2], q[3]) / (fmax || 1); if (m < 0.04) return;
          var p = toPx(q[0], q[1]), L = cell * 0.85 * Math.sqrt(m);
          arrow(ctx, p[0] - q[2] / Math.hypot(q[2], q[3]) * L / 2, p[1] + q[3] / Math.hypot(q[2], q[3]) * L / 2, q[2] / Math.hypot(q[2], q[3]) * L, -q[3] / Math.hypot(q[2], q[3]) * L, 5);
        });
        ctx.stroke(); ctx.globalAlpha = 1;
      }
      // the curve, with dots at equal time steps (close dots = slow = more occupation)
      ctx.strokeStyle = V('--data'); ctx.lineWidth = 2.5; ctx.beginPath();
      pts.forEach(function (p, k) { var q = toPx(p[0], p[1]); if (k) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
      ctx.stroke();
      ctx.fillStyle = V('--data');
      for (var k = 0; k < pts.length; k += 10) { var q = toPx(pts[k][0], pts[k][1]); ctx.beginPath(); ctx.arc(q[0], q[1], 3, 0, 7); ctx.fill(); }
      var e = toPx(pts[pts.length - 1][0], pts[pts.length - 1][1]), e0 = toPx(pts[pts.length - 2][0], pts[pts.length - 2][1]);
      ctx.beginPath(); arrow(ctx, e0[0], e0[1], e[0] - e0[0], e[1] - e0[1], 9); ctx.lineWidth = 2.5; ctx.strokeStyle = V('--data'); ctx.stroke();
      // direction v
      ctx.strokeStyle = V('--text'); ctx.lineWidth = 2; ctx.beginPath(); arrow(ctx, 34, H - 34, 24 * vx, -24 * vy, 7); ctx.stroke();
      ctx.font = '12px system-ui'; ctx.fillStyle = V('--text'); ctx.fillText('v', 34 + 28 * vx + 4, H - 34 - 28 * vy + 4);
      // ||L*||^2 = v^T [double integral of K] v (eq. 15/17)
      var sub = [], stp = Math.max(1, Math.floor(pts.length / 100)), wsub = [];
      for (k = 0; k < pts.length; k += stp) { sub.push(pts[k]); wsub.push(curve.T / Math.ceil(pts.length / stp)); }
      var nrm = 0;
      for (var a = 0; a < sub.length; a++) for (var b = 0; b < sub.length; b++) {
        var dx = sub[a][0] - sub[b][0], dy = sub[a][1] - sub[b][1];
        if (kern === 'divfree') { divFreeK(dx, dy, s, KK); nrm += wsub[a] * wsub[b] * (vx * (KK[0] * vx + KK[1] * vy) + vy * (KK[2] * vx + KK[3] * vy)); }
        else nrm += wsub[a] * wsub[b] * kf(dx * dx + dy * dy, s);
      }
      $('o-norm').textContent = fmt(nrm, 3); $('o-T').textContent = curve.T.toFixed(2) + ' s';
      $('o-peak').textContent = fmt(vmax, 3);
    }
    st = surface(cv, 0.75, draw);
    [kSel, sS, thS, arrows].forEach(function (el) { el.addEventListener('input', draw); });
    [].forEach.call(document.querySelectorAll('#o-curves button'), function (b) {
      b.addEventListener('click', function () {
        [].forEach.call(document.querySelectorAll('#o-curves button'), function (o) { o.setAttribute('aria-pressed', o === b); });
        if (b.dataset.curve === 'draw') { mode = 'draw'; $('o-hint').textContent = 'Drag on the plot to draw a trajectory. Your drawing speed is recorded: linger to add occupation.'; }
        else { $('o-hint').textContent = 'Dots are equally spaced in time: where they bunch up the curve is slow.'; setPreset(b.dataset.curve); }
      });
    });
    function toWorld(e) { var r = cv.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * 2 * XR - XR, YR - (e.clientY - r.top) / r.height * 2 * YR]; }
    cv.addEventListener('pointerdown', function (e) {
      if (mode !== 'draw') return; cv.setPointerCapture(e.pointerId);
      drawing = [{ p: toWorld(e), t: performance.now() }];
    });
    cv.addEventListener('pointermove', function (e) {
      if (!drawing) return; drawing.push({ p: toWorld(e), t: performance.now() });
      var ctx = st.ctx, n = drawing.length; if (n < 2) return;
      var a = drawing[n - 2].p, b = drawing[n - 1].p;
      ctx.strokeStyle = V('--data'); ctx.lineWidth = 2.5; ctx.beginPath();
      ctx.moveTo((a[0] + XR) / (2 * XR) * st.W, (YR - a[1]) / (2 * YR) * st.H); ctx.lineTo((b[0] + XR) / (2 * XR) * st.W, (YR - b[1]) / (2 * YR) * st.H); ctx.stroke();
    });
    function finish() {
      if (!drawing) return;
      var d = drawing; drawing = null;
      if (d.length < 6) { draw(); return; }
      var t0 = d[0].t, T = (d[d.length - 1].t - t0) / 1000, pts = [], j = 0;
      if (T < 0.05) { draw(); return; }
      for (var k = 0; k < K; k++) {                // resample uniformly in TIME, so speed is kept
        var tt = t0 + (d[d.length - 1].t - t0) * k / (K - 1);
        while (j < d.length - 2 && d[j + 1].t < tt) j++;
        var u = d[j + 1].t > d[j].t ? (tt - d[j].t) / (d[j + 1].t - d[j].t) : 0; u = Math.max(0, Math.min(1, u));
        pts.push([d[j].p[0] + (d[j + 1].p[0] - d[j].p[0]) * u, d[j].p[1] + (d[j + 1].p[1] - d[j].p[1]) * u]);
      }
      curve = { pts: pts, T: Math.min(T, 8) }; draw();
    }
    cv.addEventListener('pointerup', finish); cv.addEventListener('pointercancel', finish);
    setPreset('arc');
  })();

  // ---------------------------------------------------------------- 3. the MOCK lab
  (function lab() {
    var base = $('lab-base'); if (!base) return;
    var trail = $('lab-trail');
    var el = {
      sys: $('l-sys'), n: $('l-n'), m: $('l-m'), noise: $('l-noise'), kernel: $('l-kernel'), sigma: $('l-sigma'),
      lam: $('l-lam'), q: $('l-q'), bg: $('l-bg'), particles: $('l-particles'), data: $('l-data'), arrows: $('l-arrows')
    };
    var S = { show: 'learned', seed: 1, data: null, val: null, test: null, model: null, grid: null, user: [], busy: false };
    var GN = 48, st, tst;

    function sys() { return SYSTEMS[el.sys.value]; }
    function norm() { var b = sys().box; return { cx: (b[0] + b[1]) / 2, cy: (b[2] + b[3]) / 2, sx: (b[1] - b[0]) / 2, sy: (b[3] - b[2]) / 2 }; }
    function opts() {
      return { kernel: el.kernel.value, sigma: Math.pow(10, +el.sigma.value), lambda: Math.pow(10, +el.lam.value), q: +el.q.value, seed: 7 };
    }
    // learned field in original coordinates: f(x) = s * f~((x - c)/s)
    function rawField(model) {
      var z = norm();
      return function (x, y) { var v = model.f((x - z.cx) / z.sx, (y - z.cy) / z.sy); return [v[0] * z.sx, v[1] * z.sy]; };
    }
    function labels() {
      $('l-n-o').textContent = el.n.value; $('l-m-o').textContent = el.m.value;
      $('l-noise-o').textContent = (+el.noise.value).toFixed(1) + ' %';
      $('l-sigma-o').textContent = fmt(Math.pow(10, +el.sigma.value), 2);
      $('l-lam-o').textContent = '10^' + (+el.lam.value).toFixed(1);
      $('l-q-o').textContent = el.q.value;
      $('l-q-wrap').hidden = el.kernel.value !== 'rff';
      var N = (+el.n.value) * (+el.m.value - 1);
      $('l-N-hint').textContent = 'N = ' + N + ' segments' + (el.kernel.value === 'divfree' ? ' → a ' + 2 * N + ' × ' + 2 * N + ' system' : '');
      $('l-sysnote').textContent = sys().note;
    }
    function makeData() {
      var s = sys(), n = +el.n.value, m = +el.m.value;
      S.data = simulate(s, n, m, s.dt, +el.noise.value, 1000 * S.seed + 1);
      S.val = simulate(s, 6, m, s.dt, 0, 1000 * S.seed + 2);
      S.test = simulate(s, 8, m, s.dt, 0, 1000 * S.seed + 3);
    }
    function fitWith(o) {
      var z = norm(), s = sys();
      var segs = toSegments(S.data, 'noisy', z.cx, z.cy, z.sx, z.sy, s.dt);
      return mockFit(segs, o);
    }
    function trajErr(f, set) {     // paper eq. 28, averaged over trajectories; also the null model
      var s = sys(), h = s.dt / 4, E = 0, E0 = 0;
      set.forEach(function (tr) {
        var y = tr.clean, x = y[0][0], yy = y[0][1], e = 0, e0 = 0;
        for (var k = 1; k < y.length; k++) {
          for (var r = 0; r < 4; r++) { var p = rk4(f, x, yy, h); x = p[0]; yy = p[1]; }
          if (!isFinite(x) || !isFinite(yy)) { x = yy = 1e6; }
          e += s.dt * ((y[k][0] - x) * (y[k][0] - x) + (y[k][1] - yy) * (y[k][1] - yy));
          e0 += s.dt * ((y[k][0] - y[0][0]) * (y[k][0] - y[0][0]) + (y[k][1] - y[0][1]) * (y[k][1] - y[0][1]));
        }
        E += Math.sqrt(e); E0 += Math.sqrt(e0);
      });
      return [E / set.length, E0 / set.length];
    }
    function computeGrid() {
      var s = sys(), b = s.box, f = rawField(S.model), L = new Float32Array(GN * GN * 2), Tr = new Float32Array(GN * GN * 2);
      var near = new Uint8Array(GN * GN);
      for (var j = 0; j < GN; j++) for (var i = 0; i < GN; i++) {
        var x = b[0] + (b[1] - b[0]) * (i + 0.5) / GN, y = b[3] - (b[3] - b[2]) * (j + 0.5) / GN, k = j * GN + i;
        var v = f(x, y), t = s.f(x, y);
        L[2 * k] = v[0]; L[2 * k + 1] = v[1]; Tr[2 * k] = t[0]; Tr[2 * k + 1] = t[1];
      }
      // cells within reach of the data
      S.data.forEach(function (tr) {
        tr.noisy.forEach(function (p) {
          var i = Math.floor((p[0] - b[0]) / (b[1] - b[0]) * GN), j = Math.floor((b[3] - p[1]) / (b[3] - b[2]) * GN);
          for (var dj = -2; dj <= 2; dj++) for (var di = -2; di <= 2; di++) {
            var ii = i + di, jj = j + dj; if (ii >= 0 && jj >= 0 && ii < GN && jj < GN) near[jj * GN + ii] = 1;
          }
        });
      });
      S.grid = { L: L, T: Tr, near: near };
      // field errors and divergence (central differences on the grid)
      var num = 0, den = 0, numA = 0, denA = 0, divL = 0, divT = 0, cnt = 0;
      var hx = (b[1] - b[0]) / GN, hy = (b[3] - b[2]) / GN;
      for (var k2 = 0; k2 < GN * GN; k2++) {
        var ex = L[2 * k2] - Tr[2 * k2], ey = L[2 * k2 + 1] - Tr[2 * k2 + 1], tt = Tr[2 * k2] * Tr[2 * k2] + Tr[2 * k2 + 1] * Tr[2 * k2 + 1];
        numA += ex * ex + ey * ey; denA += tt;
        if (near[k2]) { num += ex * ex + ey * ey; den += tt; }
      }
      for (j = 1; j < GN - 1; j++) for (i = 1; i < GN - 1; i++) {
        var c = j * GN + i; if (!near[c]) continue;
        var dl = (L[2 * (c + 1)] - L[2 * (c - 1)]) / (2 * hx) + (L[2 * (c - GN) + 1] - L[2 * (c + GN) + 1]) / (2 * hy);
        var dt2 = (Tr[2 * (c + 1)] - Tr[2 * (c - 1)]) / (2 * hx) + (Tr[2 * (c - GN) + 1] - Tr[2 * (c + GN) + 1]) / (2 * hy);
        divL += Math.abs(dl); divT += Math.abs(dt2); cnt++;
      }
      return { near: Math.sqrt(num / (den || 1)), all: Math.sqrt(numA / (denA || 1)), divL: divL / (cnt || 1), divT: divT / (cnt || 1) };
    }

    function refit() {
      labels();
      var t0 = performance.now(), model;
      try { model = fitWith(opts()); } catch (err) { $('l-status').textContent = 'Fit failed: ' + err.message; return; }
      var t1 = performance.now();
      S.model = model;
      var g = computeGrid(), er = trajErr(rawField(model), S.test);
      S.user = S.user.map(function (u) { return integrateUser(u.p0); });
      $('r-N').textContent = model.N;
      $('r-sys').textContent = model.system;
      $('r-time').textContent = fmt(t1 - t0, 0) + ' ms';
      $('r-err').textContent = fmt(er[0], 3); $('r-null').textContent = fmt(er[1], 3);
      $('r-err').className = er[0] < 0.5 * er[1] ? 'good' : er[0] > er[1] ? 'bad' : '';
      $('r-ferr').textContent = fmt(100 * g.near, 1) + ' %'; $('r-ferr2').textContent = fmt(100 * g.all, 1) + ' %';
      $('r-div').textContent = fmt(g.divL, 3) + '  (true ' + fmt(g.divT, 3) + ')';
      $('l-status').textContent = '';
      drawBase();
    }
    var timer = null;
    function schedule(resample) {
      clearTimeout(timer);
      $('l-status').textContent = 'fitting…';
      timer = setTimeout(function () { if (resample) { makeData(); S.user = []; } refit(); }, 60);
    }

    function integrateUser(p0) {
      var s = sys(), f = rawField(S.model), h = s.dt / 5, steps = Math.round(1.5 * s.dt * (+el.m.value - 1) / h);
      var tr = [p0.slice()], le = [p0.slice()], x = p0[0], y = p0[1], X = p0[0], Y = p0[1], b = s.box;
      var big = 3 * Math.max(b[1] - b[0], b[3] - b[2]);
      for (var k = 0; k < steps; k++) {
        var p = rk4(s.f, x, y, h); x = p[0]; y = p[1]; if (Math.abs(x) < big && Math.abs(y) < big) tr.push([x, y]);
        var q = rk4(f, X, Y, h); X = q[0]; Y = q[1]; if (Math.abs(X) < big && Math.abs(Y) < big) le.push([X, Y]);
      }
      return { p0: p0, truth: tr, learned: le };
    }

    function drawBase() {
      if (!st || !S.grid) return;
      var ctx = st.ctx, W = st.W, H = st.H, s = sys(), b = s.box, g = S.grid;
      var px = function (x, y) { return [(x - b[0]) / (b[1] - b[0]) * W, (b[3] - y) / (b[3] - b[2]) * H]; };
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = V('--page'); ctx.fillRect(0, 0, W, H);
      var mode = el.bg.value;
      if (mode !== 'none') {
        var vals = new Float32Array(GN * GN), vmax = 0;
        for (var k = 0; k < GN * GN; k++) {
          var v = mode === 'error' ? Math.hypot(g.L[2 * k] - g.T[2 * k], g.L[2 * k + 1] - g.T[2 * k + 1])
            : Math.hypot(g.L[2 * k], g.L[2 * k + 1]);
          vals[k] = v;
        }
        if (mode === 'error') {               // color scale: error relative to the typical true speed in the data region
          var sp = 0, c = 0; for (k = 0; k < GN * GN; k++) if (g.near[k]) { sp += Math.hypot(g.T[2 * k], g.T[2 * k + 1]); c++; }
          vmax = (sp / (c || 1)) * 0.6;
        } else { for (k = 0; k < GN * GN; k++) vmax = Math.max(vmax, vals[k]); }
        paintGrid(ctx, 0, 0, W, H, GN, GN, vals, vmax, heatFn(hexToRgb(V(mode === 'error' ? '--bad' : '--accent'))));
      }
      // axes ticks at 0
      ctx.strokeStyle = V('--grid'); ctx.lineWidth = 1; ctx.beginPath();
      if (b[0] < 0 && b[1] > 0) { var a0 = px(0, b[2]), a1 = px(0, b[3]); ctx.moveTo(a0[0], a0[1]); ctx.lineTo(a1[0], a1[1]); }
      if (b[2] < 0 && b[3] > 0) { var c0 = px(b[0], 0), c1 = px(b[1], 0); ctx.moveTo(c0[0], c0[1]); ctx.lineTo(c1[0], c1[1]); }
      ctx.stroke();
      // arrows
      if (el.arrows.checked) {
        var step = 3, cell = W / GN * step, F = S.show === 'true' ? g.T : g.L, fmax = 0;
        for (k = 0; k < GN * GN; k++) fmax = Math.max(fmax, Math.hypot(F[2 * k], F[2 * k + 1]));
        ctx.strokeStyle = S.show === 'true' ? V('--truth') : V('--accent'); ctx.lineWidth = 1.2; ctx.beginPath();
        for (var j = 1; j < GN; j += step) for (var i = 1; i < GN; i += step) {
          k = j * GN + i;
          var ux = F[2 * k] / (b[1] - b[0]) * W, uy = -F[2 * k + 1] / (b[3] - b[2]) * H, m = Math.hypot(ux, uy); if (m === 0) continue;
          var Ls = cell * 0.9 * Math.sqrt(Math.hypot(F[2 * k], F[2 * k + 1]) / (fmax || 1));
          var cx = (i + 0.5) / GN * W, cy = (j + 0.5) / GN * H;
          arrow(ctx, cx - ux / m * Ls / 2, cy - uy / m * Ls / 2, ux / m * Ls, uy / m * Ls, 4.5);
        }
        ctx.stroke();
      }
      // training data
      if (el.data.checked) {
        ctx.strokeStyle = alpha(V('--data'), 0.45); ctx.lineWidth = 1; ctx.fillStyle = V('--data');
        S.data.forEach(function (tr) {
          ctx.beginPath(); tr.noisy.forEach(function (p, k2) { var q = px(p[0], p[1]); if (k2) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); }); ctx.stroke();
          tr.noisy.forEach(function (p) { var q = px(p[0], p[1]); ctx.fillRect(q[0] - 1.5, q[1] - 1.5, 3, 3); });
        });
      }
      // user trajectories
      S.user.forEach(function (u) {
        ctx.lineWidth = 2.2;
        ctx.setLineDash([6, 4]); ctx.strokeStyle = V('--text'); ctx.beginPath();
        u.truth.forEach(function (p, k2) { var q = px(p[0], p[1]); if (k2) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); }); ctx.stroke();
        ctx.setLineDash([]); ctx.strokeStyle = V('--accent'); ctx.lineWidth = 2.6; ctx.beginPath();
        u.learned.forEach(function (p, k2) { var q = px(p[0], p[1]); if (k2) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); }); ctx.stroke();
        var q0 = px(u.p0[0], u.p0[1]); ctx.fillStyle = V('--text'); ctx.beginPath(); ctx.arc(q0[0], q0[1], 4, 0, 7); ctx.fill();
      });
    }

    // particles on the overlay canvas, advected through the grid field (bilinear)
    var parts = [], prnd = mulberry32(99), running = false;
    function sampleGrid(F, x, y) {         // x, y in grid units (0..GN), y from the top
      var gx = x - 0.5, gy = y - 0.5, i0 = Math.max(0, Math.min(GN - 2, Math.floor(gx))), j0 = Math.max(0, Math.min(GN - 2, Math.floor(gy)));
      var fx = Math.max(0, Math.min(1, gx - i0)), fy = Math.max(0, Math.min(1, gy - j0)), out = [0, 0];
      for (var c = 0; c < 2; c++) {
        var a = F[2 * (j0 * GN + i0) + c], b2 = F[2 * (j0 * GN + i0 + 1) + c], d = F[2 * ((j0 + 1) * GN + i0) + c], e = F[2 * ((j0 + 1) * GN + i0 + 1) + c];
        out[c] = (a * (1 - fx) + b2 * fx) * (1 - fy) + (d * (1 - fx) + e * fx) * fy;
      }
      return out;
    }
    function frame() {
      if (!running) return;
      var ctx = tst.ctx, W = tst.W, H = tst.H;
      ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = 'rgba(0,0,0,0.07)'; ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'source-over';
      if (el.particles.checked && S.grid) {
        var s = sys(), b = s.box, F = S.show === 'true' ? S.grid.T : S.grid.L, vmax = 0;
        for (var k = 0; k < GN * GN; k++) if (S.grid.near[k]) vmax = Math.max(vmax, Math.hypot(F[2 * k] / (b[1] - b[0]), F[2 * k + 1] / (b[3] - b[2])));
        var dt = 0.12 / (vmax || 1);
        ctx.strokeStyle = S.show === 'true' ? alpha(V('--truth'), 0.8) : alpha(V('--accent'), 0.85); ctx.lineWidth = 1.3; ctx.beginPath();
        parts.forEach(function (p) {
          var v = sampleGrid(F, p[0], p[1]);
          var nx = p[0] + v[0] / (b[1] - b[0]) * GN * dt, ny = p[1] - v[1] / (b[3] - b[2]) * GN * dt;
          ctx.moveTo(p[0] / GN * W, p[1] / GN * H); ctx.lineTo(nx / GN * W, ny / GN * H);
          p[0] = nx; p[1] = ny;
          if (--p[2] < 0 || nx < 0 || ny < 0 || nx > GN || ny > GN) { p[0] = prnd() * GN; p[1] = prnd() * GN; p[2] = 40 + (prnd() * 80) | 0; }
        });
        ctx.stroke();
      }
      requestAnimationFrame(frame);
    }

    st = surface(base, 1, drawBase);
    tst = surface(trail, 1, function () {});
    for (var p = 0; p < 650; p++) parts.push([prnd() * GN, prnd() * GN, (prnd() * 120) | 0]);
    if (!reduceMotion) onVisible(base, function (vis) { if (vis && !running) { running = true; requestAnimationFrame(frame); } else if (!vis) running = false; });
    else el.particles.checked = false;

    base.parentNode.addEventListener('click', function (e) {
      if (!S.model) return;
      var r = base.getBoundingClientRect(), b = sys().box;
      var x = b[0] + (e.clientX - r.left) / r.width * (b[1] - b[0]), y = b[3] - (e.clientY - r.top) / r.height * (b[3] - b[2]);
      S.user.push(integrateUser([x, y])); if (S.user.length > 6) S.user.shift();
      drawBase();
    });

    function applySystemDefaults() {
      var s = sys(); el.sigma.value = Math.log10(s.sigma).toFixed(2); el.lam.value = s.lam; el.m.value = s.m;
    }
    el.sys.addEventListener('change', function () { applySystemDefaults(); schedule(true); });
    [el.n, el.m, el.noise].forEach(function (c) { c.addEventListener('change', function () { schedule(true); }); c.addEventListener('input', labels); });
    [el.kernel].forEach(function (c) { c.addEventListener('change', function () { schedule(false); }); });
    [el.sigma, el.lam, el.q].forEach(function (c) { c.addEventListener('change', function () { schedule(false); }); c.addEventListener('input', labels); });
    [el.bg, el.data, el.arrows].forEach(function (c) { c.addEventListener('change', drawBase); });
    [].forEach.call(document.querySelectorAll('#l-show button'), function (bt) {
      bt.addEventListener('click', function () {
        S.show = bt.dataset.show;
        [].forEach.call(document.querySelectorAll('#l-show button'), function (o) { o.setAttribute('aria-pressed', o === bt); });
        drawBase();
      });
    });
    $('l-resample').addEventListener('click', function () { S.seed++; schedule(true); });
    $('l-clear').addEventListener('click', function () { S.user = []; drawBase(); });

    // grid search on held-out validation trajectories, like the authors' tuner (but over a finer grid)
    $('l-tune').addEventListener('click', function () {
      var btn = this; if (S.busy) return; S.busy = true; btn.disabled = true;
      var sigmas = [0.1, 0.15, 0.22, 0.33, 0.5, 0.75, 1.1, 1.6], lams = [-9, -7.5, -6, -4.5, -3, -1.5], jobs = [], best = null;
      sigmas.forEach(function (sg) { lams.forEach(function (l) { jobs.push([sg, l]); }); });
      var k = 0;
      (function next() {
        if (k >= jobs.length) {
          el.sigma.value = Math.log10(best[1]).toFixed(2); el.lam.value = best[2];
          $('l-status').textContent = 'Best on validation: σ = ' + best[1] + ', λ = 10^' + best[2] + ' (Err ' + fmt(best[0], 3) + ').';
          S.busy = false; btn.disabled = false; labels(); var msg = $('l-status').textContent; refit(); $('l-status').textContent = msg; return;
        }
        var j = jobs[k++], o = opts(); o.sigma = j[0]; o.lambda = Math.pow(10, j[1]);
        try {
          var e = trajErr(rawField(fitWith(o)), S.val)[0];
          if (!best || e < best[0]) best = [e, j[0], j[1]];
        } catch (err) { /* skip */ }
        $('l-status').textContent = 'tuning ' + k + ' / ' + jobs.length + '…';
        setTimeout(next, 0);
      })();
    });

    // presets used by buttons in the text ("try this")
    [].forEach.call(document.querySelectorAll('[data-lab]'), function (bt) {
      bt.addEventListener('click', function () {
        var cfg = JSON.parse(bt.getAttribute('data-lab'));
        if (cfg.sys) { el.sys.value = cfg.sys; applySystemDefaults(); }
        ['n', 'm', 'noise', 'kernel', 'sigma', 'lam', 'q', 'bg'].forEach(function (key) { if (cfg[key] !== undefined) el[key].value = cfg[key]; });
        S.seed = cfg.seed || S.seed;
        $('lab').scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
        schedule(true);
      });
    });

    applySystemDefaults(); labels(); makeData();
    // fit once the lab is near the screen, so the page loads fast
    var started = false;
    onVisible(base, function (vis) { if (vis && !started) { started = true; schedule(false); } });
  })();

  // ---------------------------------------------------------------- 4. cost chart
  (function costDemo() {
    var cv = $('w-cost'); if (!cv) return;
    var Ns = $('c-N'), ds = $('c-d'), qs = $('c-q'), st;
    function draw() {
      var N = Math.round(Math.pow(10, +Ns.value)), d = Math.round(Math.pow(2, +ds.value)), q = Math.round(Math.pow(10, +qs.value));
      $('c-N-o').textContent = N.toLocaleString(); $('c-d-o').textContent = d; $('c-q-o').textContent = q;
      var qS = 1 + d + d * (d + 1) / 2;
      var rows = [
        ['General matrix kernel: one (Nd)×(Nd) solve', Math.pow(N * d, 3) / 3, V('--muted')],
        ['I-separable, as bounded in the paper: O(dN³)', d * Math.pow(N, 3), V('--accent')],
        ['I-separable, one shared factorization: N³/3 + dN²', Math.pow(N, 3) / 3 + d * N * N + d * N * N, V('--accent')],
        ['Explicit kernel (q random features): Nq² + q³/3 + dNq', N * q * q + q * q * q / 3 + d * N * q, V('--data')],
        ['SINDy, quadratic library (' + qS.toLocaleString() + ' terms): Nq² + q³/3', N * qS * qS + qS * qS * qS / 3 + d * N * qS, V('--truth')]
      ];
      var ctx = st.ctx, W = st.W, H = st.H; ctx.clearRect(0, 0, W, H);
      var lo = 3, hi = 22, left = 10, right = W - 110, rowH = (H - 40) / rows.length;
      var X = function (v) { return left + (right - left) * (Math.log10(Math.max(v, 1)) - lo) / (hi - lo); };
      ctx.font = '11px system-ui'; ctx.fillStyle = V('--muted'); ctx.strokeStyle = V('--grid'); ctx.lineWidth = 1;
      [3, 6, 9, 12, 15, 18, 21].forEach(function (e) {
        var x = X(Math.pow(10, e)); ctx.beginPath(); ctx.moveTo(x, 10); ctx.lineTo(x, H - 24); ctx.stroke();
        ctx.fillText('10^' + e, x - 10, H - 8);
      });
      var tLabel = function (fl) {
        var s = fl / 1e10;
        if (s < 1e-3) return '< 1 ms'; if (s < 1) return fmt(s * 1000, 0) + ' ms'; if (s < 120) return fmt(s, 1) + ' s';
        if (s < 7200) return fmt(s / 60, 0) + ' min'; if (s < 86400 * 3) return fmt(s / 3600, 0) + ' h';
        if (s < 3.15e7 * 2) return fmt(s / 86400, 0) + ' days'; return fmt(s / 3.15e7, 0) + ' years';
      };
      rows.forEach(function (r, i) {
        var y = 14 + i * rowH;
        ctx.fillStyle = V('--text'); ctx.font = '12.5px system-ui'; ctx.fillText(r[0], left, y + 11);
        var bh = Math.min(18, Math.max(8, rowH - 30));
        ctx.fillStyle = r[2]; ctx.fillRect(left, y + 18, Math.max(2, X(r[1]) - left), bh);
        ctx.fillStyle = V('--text-2'); ctx.font = '600 12px system-ui';
        ctx.fillText(tLabel(r[1]), Math.min(X(r[1]) + 6, right + 8), y + 18 + bh - 4);
      });
    }
    st = surface(cv, function (w) { return (5 * (w < 560 ? 64 : 54) + 40) / w; }, draw);
    [Ns, ds, qs].forEach(function (e) { e.addEventListener('input', draw); });
  })();

  // ---------------------------------------------------------------- 5. results (Table 2 of the paper)
  (function results() {
    var cv = $('w-res'); if (!cv) return;
    var METHODS = ['ResNet', 'eDMD-Deep', 'eDMD-Poly', 'eDMD-RFF', 'null', 'SINDy-Poly', 'ockG', 'ockL', 'ockM', 'ockF', 'Latent ODE'];
    var D = {
      'Lorenz63': [[2.07, 2.91, 2.22, 1.93, 2.56, .99, .66, .65, 2.52, 2.52, 1.49], [.014, .009, .012, .011, .011, .002, .002, .002, .012, .012, .092]],
      'Noisy FHN': [[5.94, 4.54, 4.10, 4.01, 9.69, 1.68, 1.40, 1.11, 1.41, 1.38, .64], [.064, .036, .037, .037, .043, .022, .029, .030, .029, .028, .131]],
      'Lorenz96-16': [[6.42, 5.93, 6.91, 6.22, 7.50, .40, .69, .22, .22, .22, 3.82], [.010, .040, .036, .029, .039, .0003, .0007, .0001, .0001, .0001, .138]],
      'Lorenz96-32': [[11.56, 8.79, 9.67, 8.10, 10.49, 8.56, .47, .48, .49, .47, 6.06], [.020, .057, .051, .028, .056, .037, .0001, .0001, .0001, .0001, .217]],
      'Lorenz96-128': [[24, 17, 19, 16, 21, 19, 17, 16, 16, 16, 15], [2.64, .089, .109, .201, .112, .066, .064, .035, .040, .036, .342]],
      'Lorenz96-1024': [[66.1, 26.9, 61.5, 54.2, 67.0, null, 18.0, 17.8, 17.9, 18.0, 15.8], [6.48, .41, .42, .38, .16, null, .013, .014, .013, .015, 1.04]],
      'Imaging (117-D)': [[27.4, 15.6, 15.7, 27.9, 16.2, 96.1, 15.6, 15.6, 15.7, 15.8, 14.8], [19.4, 12.5, 12.5, 19.3, 12.6, 53.7, 12.3, 12.3, 12.3, 12.4, 11.7]],
      'Plasma (6-D)': [[4.93, 4.09, 4.01, 4.07, 4.00, 3.95, 3.96, 3.96, 3.96, 3.96, 4.28], [2.89, 2.42, 2.39, 2.43, 2.41, 2.40, 2.41, 2.41, 2.41, 2.41, 2.68]]
    };
    var ds = 'Lorenz63', metric = 0, st;
    var seg = $('res-ds');
    seg.innerHTML = Object.keys(D).map(function (k) { return '<button type="button" aria-pressed="' + (k === ds) + '" data-ds="' + k + '">' + k + '</button>'; }).join('');
    [].forEach.call(seg.querySelectorAll('button'), function (b) {
      b.addEventListener('click', function () { ds = b.dataset.ds; [].forEach.call(seg.querySelectorAll('button'), function (o) { o.setAttribute('aria-pressed', o === b); }); draw(); });
    });
    [].forEach.call(document.querySelectorAll('#res-metric button'), function (b) {
      b.addEventListener('click', function () { metric = +b.dataset.m; [].forEach.call(document.querySelectorAll('#res-metric button'), function (o) { o.setAttribute('aria-pressed', o === b); }); draw(); });
    });
    function draw() {
      var ctx = st.ctx, W = st.W, H = st.H, vals = D[ds][metric], vmax = 0;
      vals.forEach(function (v) { if (v !== null) vmax = Math.max(vmax, v); });
      var minv = Math.min.apply(null, vals.filter(function (v) { return v !== null; }));
      ctx.clearRect(0, 0, W, H);
      var left = 104, right = W - 60, rowH = (H - 10) / METHODS.length;
      METHODS.forEach(function (m, i) {
        var y = 5 + i * rowH, v = vals[i], ock = m.indexOf('ock') === 0;
        ctx.font = (ock ? '600 ' : '') + '12.5px system-ui'; ctx.fillStyle = ock ? V('--accent') : V('--text-2');
        ctx.textAlign = 'right'; ctx.fillText(m === 'null' ? 'null (no change)' : m, left - 8, y + rowH * 0.64); ctx.textAlign = 'left';
        if (v === null) { ctx.fillStyle = V('--muted'); ctx.fillText('no result (too slow)', left + 4, y + rowH * 0.64); return; }
        var w = Math.max(2, (right - left) * v / vmax);
        ctx.fillStyle = ock ? V('--accent') : m === 'null' ? V('--grid') : V('--truth');
        ctx.globalAlpha = ock ? 0.9 : 0.55; ctx.fillRect(left, y + rowH * 0.18, w, rowH * 0.64); ctx.globalAlpha = 1;
        ctx.fillStyle = v === minv ? V('--good') : V('--text'); ctx.font = (v === minv ? '700 ' : '') + '12px system-ui';
        ctx.fillText(String(v) + (v === minv ? '  best' : ''), left + w + 6, y + rowH * 0.64);
      });
    }
    st = surface(cv, function (w) { return w < 560 ? 0.95 : 0.55; }, draw);
  })();

  // ---------------------------------------------------------------- code viewer: line spans, highlighting, notes
  (function codeViewer() {
    var KW = /\b(def|return|for|in|if|else|import|from|as|lambda|not|and|or|len|var|function|while)\b/g;
    function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
    function hl(line) {
      var i = line.indexOf('#'), j = line.indexOf('//'), cut = -1;
      if (i >= 0 && !/["'][^"']*#/.test(line.slice(0, i + 1))) cut = i;
      if (j >= 0 && (cut < 0 || j < cut) && !/https?:$/.test(line.slice(0, j))) cut = j;
      var code = cut >= 0 ? line.slice(0, cut) : line, com = cut >= 0 ? line.slice(cut) : '';
      var out = esc(code).replace(/("[^"]*"|'[^']*')/g, '<span class="s">$1</span>').replace(KW, '<span class="kw">$1</span>');
      return out + (com ? '<span class="c">' + esc(com) + '</span>' : '');
    }
    [].forEach.call(document.querySelectorAll('script[type="text/plain"][data-target]'), function (src) {
      var pre = document.getElementById(src.dataset.target); if (!pre) return;
      var text = src.textContent.replace(/^\n/, '').replace(/\s+$/, '');
      pre.innerHTML = text.split('\n').map(function (l, k) { return '<span class="ln" data-n="' + (k + 1) + '">' + (hl(l) || ' ') + '</span>'; }).join('');
    });
    [].forEach.call(document.querySelectorAll('.note[data-find]'), function (note) {
      note.addEventListener('click', function () {
        var pre = document.getElementById(note.dataset.pre), lines = pre.querySelectorAll('.ln'), start = 1;
        for (var q = 0; q < lines.length; q++) if (lines[q].textContent.indexOf(note.dataset.find) >= 0) { start = q + 1; break; }
        var r = [start, start + (+note.dataset.count || 1) - 1];
        [].forEach.call(note.parentNode.querySelectorAll('.note'), function (o) { o.classList.toggle('on', o === note); });
        var first = null;
        [].forEach.call(pre.querySelectorAll('.ln'), function (l) {
          var n = +l.dataset.n, on = n >= r[0] && n <= (r[1] || r[0]); l.classList.toggle('hl', on); if (on && !first) first = l;
        });
        if (first) {
          pre.scrollTop += first.getBoundingClientRect().top - pre.getBoundingClientRect().top - 40;
          var pr = pre.getBoundingClientRect();
          if (pr.top < 0 || pr.bottom > innerHeight) pre.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
        }
      });
    });
  })();
})();

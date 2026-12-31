/* dsp.js：訊號處理（對應 Python 版 audio_processor.py）
 * 純函式，不碰畫面，可以在 Node 裡單獨測試。 */
(function (root) {
  "use strict";
  const REF = 20e-6;               // 與 Python 版相同的參考值；麥克風沒有校正，所以是「相對」音量
  const FFT_SIZE = 16384;

  const hannCache = new Map();
  function hann(n) {
    if (!hannCache.has(n)) {
      const w = new Float64Array(n);
      for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      hannCache.set(n, w);
    }
    return hannCache.get(n);
  }

  const twCache = new Map();
  function twiddle(n) {
    if (!twCache.has(n)) {
      const c = new Float64Array(n / 2), s = new Float64Array(n / 2);
      for (let i = 0; i < n / 2; i++) {
        c[i] = Math.cos((2 * Math.PI * i) / n);
        s[i] = -Math.sin((2 * Math.PI * i) / n);
      }
      twCache.set(n, { c, s });
    }
    return twCache.get(n);
  }

  /** 就地 radix-2 FFT */
  function fft(re, im) {
    const n = re.length, { c, s } = twiddle(n);
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1, stride = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0, t = 0; k < half; k++, t += stride) {
          const a = i + k, b = a + half;
          const xr = re[b] * c[t] - im[b] * s[t];
          const xi = re[b] * s[t] + im[b] * c[t];
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }

  /** 加 Hann 窗的振幅頻譜 |FFT|/N，定義與 Python 版一致 */
  function spectrum(samples) {
    const n = samples.length, w = hann(n);
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = samples[i] * w[i];
    fft(re, im);
    const mag = new Float64Array(n / 2 + 1);
    for (let i = 0; i <= n / 2; i++) mag[i] = Math.hypot(re[i], im[i]) / n;
    return mag;
  }

  const toDb = (rms) => 20 * Math.log10(rms / REF + 1e-12);

  /** 全頻音量：整段聲音的 RMS */
  function fullBandDb(samples) {
    let s = 0;
    for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
    return toDb(Math.sqrt(s / samples.length));
  }

  /** 窄頻音量：只取頻率 f 那個成分的 RMS（單頻 DFT，Hann 窗）
   *  單一純音時，結果與全頻音量相同；講話聲等其他頻率會被排除。 */
  function narrowBandDb(samples, sampleRate, f) {
    const n = samples.length, w = hann(n), dw = (2 * Math.PI * f) / sampleRate;
    const cr = Math.cos(dw), ci = Math.sin(dw);
    let pr = 1, pi = 0, re = 0, im = 0, sw = 0;
    for (let i = 0; i < n; i++) {
      const x = samples[i] * w[i];
      re += x * pr; im -= x * pi; sw += w[i];
      const t = pr * cr - pi * ci; pi = pr * ci + pi * cr; pr = t;
      if ((i & 1023) === 1023) { const g = 1 / Math.hypot(pr, pi); pr *= g; pi *= g; }
    }
    const amp = (2 * Math.hypot(re, im)) / sw;
    return toDb(amp / Math.SQRT2);
  }

  function maxAbs(samples) {
    let m = 0;
    for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > m) m = a; }
    return m;
  }

  /** 三點拋物線內插（對數振幅），回傳相對中心的位移與峰值 */
  function parabolic(a, b, c) {
    const d = a - 2 * b + c;
    if (Math.abs(d) < 1e-12) return { delta: 0, value: b };
    const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d));
    return { delta, value: b - 0.25 * (a - c) * delta };
  }

  /** 找局部極大值與 prominence，結果與 scipy.signal.find_peaks 相同 */
  function findPeaks(y, minProm) {
    const out = [], n = y.length;
    let i = 1;
    while (i < n - 1) {
      if (y[i - 1] < y[i]) {
        let j = i + 1;
        while (j < n - 1 && y[j] === y[i]) j++;
        if (y[j] < y[i]) {
          const p = (i + j - 1) >> 1;
          let l = p, lm = y[p];
          while (l >= 0 && y[l] <= y[p]) { if (y[l] < lm) lm = y[l]; l--; }
          let r = p, rm = y[p];
          while (r < n && y[r] <= y[p]) { if (y[r] < rm) rm = y[r]; r++; }
          const prom = y[p] - Math.max(lm, rm);
          if (prom >= minProm) out.push({ i: p, prom });
          i = j;
        }
      }
      i++;
    }
    return out;
  }

  /** 即時頻譜的峰。門檻是「最高峰的幾分之幾」，麥克風大小聲都適用 */
  function spectrumPeaks(mag, df, fMin, fMax, frac, topN) {
    const a = Math.max(1, Math.ceil(fMin / df)), b = Math.min(mag.length - 2, Math.floor(fMax / df));
    if (b - a < 3) return [];
    const roi = mag.subarray(a, b + 1);
    let mx = 0; for (const v of roi) if (v > mx) mx = v;
    const med = Float64Array.from(roi).sort()[roi.length >> 1];
    const need = Math.max(mx * frac, med * 8);
    if (!(mx > 0)) return [];
    return findPeaks(roi, need)
      .sort((p, q) => roi[q.i] - roi[p.i]).slice(0, topN)
      .map(({ i }) => {
        const k = i + a, L = (v) => Math.log(v + 1e-20);
        const { delta, value } = parabolic(L(mag[k - 1]), L(mag[k]), L(mag[k + 1]));
        return { f: (k + delta) * df, amp: Math.exp(value) };
      });
  }

  /** 範圍內最強的頻率（含內插） */
  function strongest(mag, df, fMin, fMax) {
    const a = Math.max(1, Math.ceil(fMin / df)), b = Math.min(mag.length - 2, Math.floor(fMax / df));
    let k = a;
    for (let i = a; i <= b; i++) if (mag[i] > mag[k]) k = i;
    const L = (v) => Math.log(v + 1e-20);
    return (k + parabolic(L(mag[k - 1]), L(mag[k]), L(mag[k + 1])).delta) * df;
  }

  /** 掃頻頻率序列；起點大於終點時由高往低 */
  function freqList(start, end, step) {
    step = Math.abs(step) || 1;
    const dir = end >= start ? 1 : -1, n = Math.floor(Math.abs(end - start) / step + 1e-9);
    const out = [];
    for (let i = 0; i <= n; i++) out.push(+(start + dir * i * step).toFixed(3));
    if (Math.abs(out[out.length - 1] - end) > 1e-6) out.push(end);
    return out;
  }

  /** 從 [{f, y}]（依頻率排序）取最高點；左右等距時做拋物線內插 */
  function curveMax(pts) {
    let k = 0;
    for (let i = 1; i < pts.length; i++) if (pts[i].y > pts[k].y) k = i;
    const edge = k === 0 || k === pts.length - 1;
    if (edge) return { f: pts[k].f, y: pts[k].y, edge };
    const h1 = pts[k].f - pts[k - 1].f, h2 = pts[k + 1].f - pts[k].f;
    if (Math.abs(h1 - h2) > 1e-6) return { f: pts[k].f, y: pts[k].y, edge };
    const { delta, value } = parabolic(pts[k - 1].y, pts[k].y, pts[k + 1].y);
    return { f: pts[k].f + delta * h1, y: value, edge };
  }

  /** 細掃的峰頂。最高點在範圍邊緣時，優先找中間的峰（起伏至少 2 dB），沒有才用邊緣那一點 */
  function finePeak(pts) {
    const top = curveMax(pts);
    if (!top.edge) return { ...top, inner: false };
    const pk = findPeaks(Float64Array.from(pts, (p) => p.y), 2).sort((a, b) => pts[b.i].y - pts[a.i].y)[0];
    if (!pk) return { ...top, inner: false };
    return { ...curveMax(pts.slice(pk.i - 1, pk.i + 2)), edge: true, inner: true };
  }

  const api = { FFT_SIZE, spectrum, fullBandDb, narrowBandDb, maxAbs, findPeaks,
    spectrumPeaks, strongest, freqList, curveMax, finePeak, parabolic };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.DSP = api;
})(typeof self !== "undefined" ? self : this);

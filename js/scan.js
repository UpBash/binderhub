/* Card scanner: reads the name and the set code or number printed on a card, on the device itself, and finds
   the printing in the catalogue. Text recognition is Tesseract.js (Apache-2.0), served from vendor/ocr and
   loaded only when the scanner opens.
   BHScan.read(image) → texts of strips of the card; BHScan.match(texts, catalogues) → likely printings. */
(function () {
  const V = 'vendor/ocr/';
  let wp = null;
  const loadScript = src => new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.onload = res;
    s.onerror = () => rej(new Error('Could not load the scanner. Check your connection.')); document.head.appendChild(s);
  });
  function worker() {
    if (!wp) {
      wp = (window.Tesseract ? Promise.resolve() : loadScript(V + 'tesseract.min.js'))
        .then(() => Tesseract.createWorker('eng', 1, { workerPath: V + 'worker.min.js', corePath: V, langPath: V, gzip: true, workerBlobURL: false }))
        .then(async w => { await w.setParameters({ debug_file: '/dev/null' }).catch(() => {}); return w });   /* no engine chatter in the console */
      wp.catch(() => { wp = null });
    }
    return wp;
  }

  /* strips of a card, as fractions of its width and height [name, x0, y0, x1, y1, page mode, width to scale to, clean up]:
     the name at the top, the band under the artwork (Yu-Gi-Oh! set code) and the bottom edge (Pokémon, Magic and One Piece
     numbers; One Piece names), the bottom twice: as photographed and cleaned up to black on white */
  const BANDS = [
    ['name', .03, .02, .86, .135, '6', 1500, 0],
    ['mid', .40, .66, .98, .80, '11', 1700, 1],
    ['low', 0, .80, 1, 1, '11', 2000, 0],
    ['lowb', 0, .80, 1, 1, '11', 2000, 1]];
  const dims = s => [s.videoWidth || s.naturalWidth || s.width, s.videoHeight || s.naturalHeight || s.height];
  function crop(src, b) {
    const [W, H] = dims(src), [, x0, y0, x1, y1, , target, clean] = b, sw = W * (x1 - x0), sh = H * (y1 - y0), sc = Math.min(4, target / sw);
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(sw * sc)); c.height = Math.max(1, Math.round(sh * sc));
    const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high';
    g.drawImage(src, W * x0, H * y0, sw, sh, 0, 0, c.width, c.height);
    const im = g.getImageData(0, 0, c.width, c.height), p = im.data, w = c.width, h = c.height, n = w * h, a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = (p[i * 4] * 299 + p[i * 4 + 1] * 587 + p[i * 4 + 2] * 114) / 1000;
    let out;
    if (clean) {
      /* ink is what stands out from its surroundings; dark or light ink, whichever is rarer nearby, so light text on dark works too */
      const r = Math.max(8, h / 7 | 0), m = boxMean(a, w, h, r), C = 18, dk = new Float32Array(n), lt = new Float32Array(n);
      for (let i = 0; i < n; i++) { dk[i] = a[i] < m[i] - C ? 1 : 0; lt[i] = a[i] > m[i] + C ? 1 : 0 }
      const dm = boxMean(dk, w, h, r * 3), lm = boxMean(lt, w, h, r * 3); out = new Uint8ClampedArray(n);
      for (let i = 0; i < n; i++) out[i] = (lm[i] < dm[i] ? lt[i] : dk[i]) ? 0 : 255;
    } else {
      /* grey, with the contrast stretched between the darkest and lightest 2% */
      const hist = new Uint32Array(256); for (let i = 0; i < n; i++) hist[a[i] | 0]++;
      let lo = 0, hi = 255, acc = 0; while (lo < 255 && (acc += hist[lo]) < n * .02) lo++; acc = 0; while (hi > 0 && (acc += hist[hi]) < n * .02) hi--;
      const k = hi > lo ? 255 / (hi - lo) : 1; out = new Uint8ClampedArray(n); for (let i = 0; i < n; i++) out[i] = (a[i] - lo) * k;
    }
    for (let i = 0; i < n; i++) { p[i * 4] = p[i * 4 + 1] = p[i * 4 + 2] = out[i]; p[i * 4 + 3] = 255 }
    g.putImageData(im, 0, 0); return c;
  }
  function boxMean(a, w, h, r) {
    const I = new Float64Array((w + 1) * (h + 1)), o = new Float32Array(w * h);
    for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) { s += a[y * w + x]; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + s } }
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        o[y * w + x] = (I[y1 * (w + 1) + x1] - I[y0 * (w + 1) + x1] - I[y1 * (w + 1) + x0] + I[y0 * (w + 1) + x0]) / ((x1 - x0) * (y1 - y0));
      }
    }
    return o;
  }
  async function read(src) {
    const w = await worker(), out = {};
    for (const b of BANDS) { await w.setParameters({ tessedit_pageseg_mode: b[5] }); out[b[0]] = (await w.recognize(crop(src, b))).data.text }
    return out;
  }

  /* ---------- matching what was read against the catalogue ---------- */
  const norm = s => (s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  /* letters and digits that recognition confuses, folded together, so "OP1O-O38" and "0P10-038" compare equal */
  const canon = s => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/[OQDU]/g, '0').replace(/[IL]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2');
  function fuzzyIn(text, word, maxSub) { /* is word in text, with at most maxSub characters different? */
    const L = word.length; if (!L || L > text.length) return -1; let best = -1;
    for (let i = 0; i + L <= text.length; i++) {
      let d = 0; for (let j = 0; j < L && d <= maxSub; j++) if (text[i + j] !== word[j]) d++;
      if (d <= maxSub && (best < 0 || d < best)) { best = d; if (!d) return 0 }
    }
    return best;
  }
  const tri = s => { const t = new Set(), x = '  ' + s + ' '; for (let i = 0; i + 3 <= x.length; i++) t.add(x.substr(i, 3)); return t };
  const dice = (A, B) => { let k = 0; for (const t of A) if (B.has(t)) k++; return 2 * k / (A.size + B.size || 1) };

  function prep(t) {
    const all = [t.name, t.mid, t.low, t.lowb].join('\n');
    return {
      all, nameN: ' ' + norm(t.name) + ' ', allN: ' ' + norm(all) + ' ', canon: canon(all),
      nameLines: (t.name || '').split('\n').map(norm).filter(s => s.length >= 3),
      lowLines: [t.low, t.lowb, t.mid].join('\n').split('\n').map(norm).filter(s => s.length >= 4),
      words: new Set(all.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean)),
      nums: new Set((all.match(/\d+[a-z]?/gi) || []).map(n => n.replace(/^0+(?=\d)/, '').toLowerCase())),
      digits: all.replace(/[Oo]/g, '0').replace(/[lI|]/g, '1'),
      flat: all.toUpperCase().replace(/\s+/g, ' '),
      totals: [...all.replace(/[Oo]/g, '0').matchAll(/(\d{1,4})\s?\/\s?(\d{2,4})/g)].map(m => [m[1].replace(/^0+(?=\d)/, ''), +m[2]]),
    };
  }
  /* how well the code or number of printing i fits the text: 0 (nothing) to 3 (exact) */
  function codeFit(g, d, i, T) {
    const c = d.cards[i], s = d.sets[c[1]], no = String(c[2]);
    if (g === 'yugioh' || g === 'onepiece') {
      const k = canon(no), f = fuzzyIn(T.canon, k, k.length >= 7 ? 1 : 0);
      if (f === 0) return 3; if (f === 1) return 2;
      const m = no.match(/^([A-Z0-9]+)-([A-Z]*)(\d+)$/i);   /* another language: LOB-DE053 for LOB-EN053 */
      if (m && new RegExp(canon(m[1]) + '[A-Z0-9]{0,2}' + m[3]).test(T.canon)) return 2;
      return 0;
    }
    const n = no.replace(/^0+(?=\d)/, '').toLowerCase(), set = canon(s[0]);
    let f = 0;
    if (g === 'pokemon' && s[5] && new RegExp('(^|\\D)0*' + n + '\\s?[/7]?\\s?' + s[5] + '(\\D|$)', 'i').test(T.digits)) f = 2.5;
    else if (g === 'magic' && new RegExp('(^|\\D)0*' + n + '(\\s?/\\s?\\d{2,4})?[^A-Z0-9]{0,4}([A-Z][^A-Z0-9]{1,4})?' + s[0].replace(/\W/g, '') + '(\\W|$)').test(T.flat)) return 3;
    else if (T.nums.has(n)) f = g === 'magic' ? 1.5 : 1;
    if (set.length >= 3 && [...T.words].some(w => w.length >= 3 && canon(w) === set)) f += f ? 1 : .5;
    return Math.min(3, f);
  }
  /* catalogues: [{g, d}] with d as the site builds it (cards, sets, byName). Returns printings, best first */
  function match(t, catalogues) {
    const T = prep(t), found = [];
    for (const { g, d } of catalogues) {
      if (!d.scanNames) { d.scanNames = [...d.byName.keys()].map(n => [n, norm(n)]).filter(x => x[1].length >= 3); }
      const names = new Map();   /* name → how well it fits */
      for (const [n, k] of d.scanNames) {
        if (T.nameN.includes(' ' + k + ' ')) names.set(n, Math.max(names.get(n) || 0, 3 + k.length / 100));
        else if (g === 'onepiece' && k.length >= 4 && T.allN.includes(' ' + k + ' ')) names.set(n, Math.max(names.get(n) || 0, 2.6 + k.length / 100));
      }
      /* misread names: compare the top lines (and the bottom lines, where One Piece prints the name) with every name */
      const lines = [...T.nameLines.map(l => [l, 1]), ...(g === 'onepiece' ? T.lowLines.map(l => [l, .9]) : [])].map(([l, wt]) => [tri(l), l, wt]);
      if (lines.length) {
        const best = [];
        for (const [n, k] of d.scanNames) {
          if (k.length < 4) continue; const A = tri(k);
          for (const [B, l, wt] of lines) {
            const sc = dice(A, B) * wt * Math.min(1, (k.length + 4) / (l.length + 2));   /* a short name inside a long line counts less */
            if (sc >= .45) best.push([sc, n]);
          }
        }
        best.sort((a, b) => b[0] - a[0]).slice(0, 6).forEach(([sc, n]) => names.set(n, Math.max(names.get(n) || 0, 3.2 * sc)));
      }
      const seen = new Set(), add = (i, nameFit) => {
        if (seen.has(i)) return; seen.add(i);
        if (!nameFit) { const cn = d.cards[i][0]; for (const [n, fit] of names) if (cn.startsWith(n + ' ') || n.startsWith(cn + ' ')) nameFit = Math.max(nameFit, fit * .9) } const cf = codeFit(g, d, i, T); found.push({ g, i, score: nameFit + cf * 1.3, nameFit, codeFit: cf }) };
      for (const [n, fit] of names) for (const i of d.byName.get(n) || []) add(i, fit);
      /* codes without a recognised name: exact codes found in the text */
      if (g === 'yugioh' || g === 'onepiece') {
        for (const m of T.all.toUpperCase().replace(/[‐-―−~]/g, '-').matchAll(/([A-Z0-9]{2,5})\s?-\s?([A-Z]{0,2})\s?([0-9OIL]{3})/g)) {
          const no = (m[1] + '-' + m[2] + m[3].replace(/O/g, '0').replace(/[IL]/g, '1')).toLowerCase(), i = d.byNum.get(no);
          if (i != null) for (const j of d.byName.get(d.cards[i][0]) || []) if (String(d.cards[j][2]).toLowerCase() === no) add(j, 0);
        }
      } else {
        for (const w of T.words) {
          if (w.length < 3) continue; const si = d.sets.findIndex(s => s[0].toUpperCase() === w); if (si < 0) continue;
          for (const n of T.nums) { const i = d.byNum.get((d.sets[si][0] + '|' + n).toLowerCase()); if (i != null) add(i, 0) }
        }
        if (g === 'pokemon') for (const [n, tot] of T.totals) d.sets.forEach(s => { if (s[5] === tot) { const i = d.byNum.get((s[0] + '|' + n).toLowerCase()); if (i != null) add(i, 0) } });
      }
    }
    return found.filter(x => x.score >= 2.2).sort((a, b) => b.score - a.score);
  }
  window.BHScan = { worker, read, match, crop, BANDS, prep, codeFit };
})();

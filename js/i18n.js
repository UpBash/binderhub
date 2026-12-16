/* Translations. The page is written in English; this swaps every English text it shows (and placeholders,
   labels and tooltips) for the visitor's language as it is drawn, using i18n/<lang>.json.
   Keys are the English text with numbers replaced by {0}, {1}…, so "From €2.50 · 3 offers" uses "From {0}"
   and "{0} offers". Keys may also hold {A}, {B}… for free text such as a card name: "Listed {0}× {A} at {1}".
   Card names and anything inside translate="no" are never touched. English loads nothing. */
(() => {
  const LANGS = {
    en: ['English', 'en-GB'], de: ['Deutsch', 'de-DE'], fr: ['Français', 'fr-FR'],
    it: ['Italiano', 'it-IT'], es: ['Español', 'es-ES'], el: ['Ελληνικά', 'el-GR'],
  };
  let lang = null;
  try { lang = localStorage.getItem('bh-lang') } catch (e) {}
  if (!LANGS[lang]) {
    lang = 'en';
    for (const l of navigator.languages || [navigator.language || 'en']) {
      const k = String(l).slice(0, 2).toLowerCase();
      if (LANGS[k]) { lang = k; break }
    }
  }
  let collect = false;
  try { collect = localStorage.getItem('bh-i18n-collect') === '1' } catch (e) {}
  const api = window.BHI18N = {
    lang, locale: LANGS[lang][1], langs: LANGS, t: s => s,
    set(l) { try { localStorage.setItem('bh-lang', l) } catch (e) {} location.reload() },
  };
  document.documentElement.lang = lang;
  if (lang === 'en' && !collect) return;

  const SKIP = '[translate=no],script,style,code,pre,textarea,.nm,.wm,#dName,[data-card],[data-open]'; // card names stay as printed
  const NUM = /(?:[€$]\s?)?\d+(?:[.,  ]\d{3})*(?:[.,]\d+)?(?:[\s  ]?[€$])?/g;
  const D = new Map(), P = [];
  const seen = window.__i18nSeen = new Map();

  function load(dict) {
    for (const [k, v] of Object.entries(dict)) {
      if (/\{[A-Z]\}/.test(k)) {
        const names = [];
        const src = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{([A-Z])\\\}/g, (_, n) => { names.push(n); return '(.+?)' });
        P.push([new RegExp('^' + src + '$'), v, names]);
      } else D.set(k, v);
    }
    P.sort((a, b) => b[0].source.length - a[0].source.length); // the most specific pattern first
  }

  function tr(text, depth = 0) {
    const norm = text.replace(/\s+/g, ' ').trim();
    if (!norm || !/\p{L}/u.test(norm)) return null;
    if (collect) {
      const nums = []; const tpl = norm.replace(NUM, m => '{' + (nums.push(m) - 1) + '}');
      if (!seen.has(tpl)) {
        seen.set(tpl, norm);
        if (window.__reportSeen) { (api._buf || (api._buf = [])).push([tpl, norm]); clearTimeout(api._ft); api._ft = setTimeout(() => { window.__reportSeen(api._buf.splice(0)) }, 200) }
      }
      return null;
    }
    if (D.has(norm)) return D.get(norm);
    const nums = [];
    const tpl = norm.replace(NUM, m => '{' + (nums.push(m) - 1) + '}');
    const put = s => s.replace(/\{(\d+)\}/g, (m, i) => nums[i] ?? m);
    if (nums.length && D.has(tpl)) return put(D.get(tpl));
    for (const [re, out, names] of P) {
      const m = tpl.match(re);
      if (!m) continue;
      return put(out.replace(/\{([A-Z])\}/g, (_, n) => {
        const v = m[names.indexOf(n) + 1] ?? '';
        const inner = depth < 2 ? tr(put(v), depth + 1) : null; // a game or category name inside also gets translated
        return inner ?? v;
      }));
    }
    if (depth < 2 && norm.includes(' · ')) {
      let changed = false;
      const parts = norm.split(' · ').map(p => { const t = tr(p, depth + 1); if (t != null) changed = true; return t ?? p });
      if (changed) return parts.join(' · ');
    }
    return null;
  }
  api.t = s => tr(s) ?? s;

  let miss = null; // test aid: localStorage bh-i18n-miss=1 lists texts that stayed in English in window.__i18nMiss
  try { if (localStorage.getItem('bh-i18n-miss') === '1') miss = window.__i18nMiss = new Set() } catch (e) {}
  const done = new WeakMap();
  function node(n) {
    const v = n.data;
    if (done.get(n) === v) return;
    const p = n.parentElement;
    if (!p || p.closest(SKIP)) { done.set(n, v); return }
    const r = tr(v);
    if (r != null) {
      const nv = v.match(/^\s*/)[0] + r + v.match(/\s*$/)[0];
      done.set(n, nv);
      if (nv !== v) n.data = nv;
    } else { if (miss && /\p{L}/u.test(v)) miss.add(v.replace(/\s+/g, ' ').trim()); done.set(n, v) }
  }
  const ATTRS = ['placeholder', 'aria-label', 'title', 'alt', 'data-l'];
  const ASEL = ATTRS.map(a => `[${a}]`).join(',');
  function attrs(el) {
    if (el.closest(SKIP)) return;
    const memo = el.__bhI18n || (el.__bhI18n = {});
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (v == null || memo[a] === v) continue;
      const r = tr(v);
      if (r == null && miss && /\p{L}/u.test(v)) miss.add(a + ': ' + v);
      memo[a] = r ?? v;
      if (r != null && r !== v) el.setAttribute(a, r);
    }
  }
  function walk(root) {
    if (root.nodeType === 3) return node(root);
    if (root.nodeType !== 1) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) node(w.currentNode);
    if (root.matches(ASEL)) attrs(root);
    root.querySelectorAll(ASEL).forEach(attrs);
  }
  const titleFix = () => { const r = tr(document.title); if (r != null && r !== document.title) document.title = r };
  const origConfirm = window.confirm.bind(window);
  window.confirm = m => origConfirm(api.t(String(m)));
  const origAlert = window.alert.bind(window);
  window.alert = m => origAlert(api.t(String(m)));

  function start() {
    walk(document.body); titleFix();
    new MutationObserver(ms => {
      for (const m of ms) {
        if (m.type === 'childList') m.addedNodes.forEach(walk);
        else if (m.type === 'characterData') node(m.target);
        else attrs(m.target);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    const t = document.querySelector('title');
    if (t) new MutationObserver(titleFix).observe(t, { childList: true, characterData: true, subtree: true });
    document.documentElement.classList.remove('i18n-wait');
  }
  const ready = new Promise(r => document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', r, { once: true }) : r());
  if (collect && lang === 'en') { ready.then(start); return }
  // hide the page until the words arrive, so it does not flash in English (at most 2.5 s)
  document.documentElement.classList.add('i18n-wait');
  const fail = setTimeout(() => document.documentElement.classList.remove('i18n-wait'), 2500);
  const v = document.currentScript && document.currentScript.dataset.v || '';
  Promise.all([fetch(`i18n/${lang}.json${v ? '?v=' + v : ''}`).then(r => r.ok ? r.json() : {}).catch(() => ({})), ready])
    .then(([dict]) => { clearTimeout(fail); load(dict); start() });
})();

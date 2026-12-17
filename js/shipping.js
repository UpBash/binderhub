/* Binderhub shipping quotes.
   quote(data, seller, to, cards, value) picks the cheapest way a seller can send `cards` cards worth `value` euros
   to country `to`, from the postal presets in data/shipping.json and the seller's own settings.
   The database has the same rules in public.ship_quote (supabase/schema.sql); tools/shipcheck.mjs compares them.
   Works in the browser (window.BHShip) and in Node (module.exports). */
(function (root) {
  const ZONE_WORDS = ['domestic', 'eu', 'europe', 'world'];
  const ISO = /^[A-Z]{2}$/;

  function zoneOf(data, from, to) {
    if (from === to) return 'domestic';
    if (data.eu.includes(from) && data.eu.includes(to)) return 'eu';
    if (data.eu.includes(to) || data.europe.includes(to)) return 'europe';
    return 'world';
  }

  // estimated parcel: grams and thickness for n cards, or null when there are too many for one parcel
  function parcel(data, n) {
    const p = data.packaging;
    const band = p.bands.find(b => n <= b[0]);
    if (!band) return null;
    return { grams: band[1] + p.per_card_g * n, mm: band[2] };
  }

  const matches = (m, zone, to) => (m.zones || []).some(z => z === zone || z === to) && !(m.except || []).includes(to);

  // validate a seller's settings; returns a clean copy or throws with a message for the seller
  function clean(s) {
    s = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
    const num = (v, lo, hi, what) => {
      if (v === null || v === undefined || v === '') return null;
      const x = Number(v);
      if (!Number.isFinite(x) || x < lo || x > hi) throw new Error(`${what} must be between ${lo} and ${hi}`);
      return Math.round(x * 100) / 100;
    };
    const out = {
      untracked_max: num(s.untracked_max, 0, 100000, 'Tracked shipping above'),
      free_over: num(s.free_over, 1, 100000, 'Free shipping over'),
      handling: num(s.handling, 0, 50, 'Handling fee') || 0,
      off: [],
      custom: [],
    };
    if (s.off !== undefined && !Array.isArray(s.off)) throw new Error('Switched-off methods must be a list');
    for (const id of s.off || []) {
      if (typeof id !== 'string' || !/^[a-z0-9_]{1,40}$/.test(id)) throw new Error('Unknown method in the switched-off list');
      if (!out.off.includes(id)) out.off.push(id);
    }
    if (out.off.length > 60) throw new Error('Too many switched-off methods');
    if (s.custom !== undefined && !Array.isArray(s.custom)) throw new Error('Your own methods must be a list');
    if ((s.custom || []).length > 10) throw new Error('Up to 10 of your own methods');
    (s.custom || []).forEach((c, i) => {
      const name = String((c && c.name) || '').trim();
      if (!name || name.length > 60) throw new Error(`Method ${i + 1}: give it a name (up to 60 characters)`);
      const zones = Array.isArray(c.zones) ? c.zones.filter(z => ZONE_WORDS.includes(z) || ISO.test(z)) : [];
      if (!zones.length || zones.length > 40) throw new Error(`${name}: choose where it goes`);
      const maxCards = Number(c.max_cards);
      if (!Number.isInteger(maxCards) || maxCards < 1 || maxCards > 10000) throw new Error(`${name}: up to how many cards? (1 to 10,000)`);
      const price = num(c.price, 0, 500, `${name}: price`);
      if (price === null) throw new Error(`${name}: enter a price`);
      out.custom.push({ id: 'c' + (i + 1), name, zones: [...new Set(zones)], tracked: !!c.tracked, max_cards: maxCards, price });
    });
    return out;
  }

  /* seller: { country, shipping }  (shipping as saved by the seller; may be null)
     tracked: the buyer asked for tracked postage. Parcels worth more than data.untracked_max_default (€25) always go
     tracked; a seller can set a lower limit, not a higher one.
     returns { cost, method, name, tracked, zone, grams, mm, free, warn, limit, need, can_track } or { error } */
  function quote(data, seller, to, cards, value, tracked) {
    const from = seller && seller.country;
    if (!to) return { error: 'Choose the country to ship to' };
    if (!from) return { error: 'This seller has not set their country yet' };
    const n = Math.max(1, Math.floor(cards || 0));
    const p = parcel(data, n);
    if (!p) return { error: 'Too many cards for one parcel: ask the seller' };
    let s;
    try { s = clean(seller.shipping) } catch (e) { s = clean({}) }
    const zone = zoneOf(data, from, to);
    const cands = [];
    const preset = data.countries[from];
    const fx = preset && preset.currency !== 'EUR' ? (data.fx || {})[preset.currency] : 1;
    if (preset && fx) {
      for (const m of preset.methods) {
        if (s.off.includes(m.id) || !matches(m, zone, to) || p.mm < (m.min_mm || 0)) continue;
        let best = null;
        for (const [g, mm, price] of m.steps) {
          if (p.grams <= g && p.mm <= mm && (best === null || price < best)) best = price;
        }
        if (best !== null) cands.push({ method: m.id, name: m.name, tracked: !!m.tracked, cents: Math.round(Math.round(best * 100) * fx) });
      }
    }
    for (const c of s.custom) {
      if (n <= c.max_cards && matches(c, zone, to)) cands.push({ method: c.id, name: c.name, tracked: c.tracked, cents: Math.round(c.price * 100) });
    }
    if (!cands.length) return { error: 'This seller does not ship there yet' };
    const limit = Math.min(s.untracked_max === null ? data.untracked_max_default : s.untracked_max, data.untracked_max_default);
    const need = value > limit, needTracked = need || !!tracked, canTrack = cands.some(c => c.tracked);
    let pool = needTracked ? cands.filter(c => c.tracked) : cands;
    let warn = null;
    if (!pool.length) { pool = cands; warn = 'untracked' }
    pool.sort((a, b) => a.cents - b.cents || (b.tracked - a.tracked) || (a.method < b.method ? -1 : 1));
    const pick = pool[0];
    const free = s.free_over !== null && value >= s.free_over;
    const cost = free ? 0 : (pick.cents + Math.round(s.handling * 100)) / 100;
    return { cost, method: pick.method, name: pick.name, tracked: pick.tracked, zone, grams: p.grams, mm: p.mm, free, warn, limit, need, can_track: canTrack };
  }

  // every country a buyer can choose, grouped for a <select>
  function countryGroups(data) {
    const by = list => list.map(c => [c, data.names[c] || c]).sort((a, b) => a[1].localeCompare(b[1]));
    return [['European Union', by(data.eu)], ['Rest of Europe', by(data.europe)], ['Outside Europe', by(data.world)]];
  }

  const api = { quote, clean, zoneOf, parcel, countryGroups };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BHShip = api;
})(typeof window !== 'undefined' ? window : globalThis);

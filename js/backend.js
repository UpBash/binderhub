/* Binderhub accounts backend.
   One interface, two implementations:
   - Supabase, when config.js has a project URL and public key: real accounts and shared data.
   - Demo, otherwise: the same features, stored only in this browser, for trying the site. */
(function () {
  const cfg = window.BH_CONFIG || {};
  const LANGS = ['EN', 'DE', 'FR', 'IT', 'ES', 'PT', 'NL', 'PL', 'JA', 'KO', 'ZH'];
  const CARD_FIELDS = ['game', 'card_key', 'card_name', 'set_code', 'set_name', 'number', 'version'];
  const pick = (o, ks) => Object.fromEntries(ks.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  const USER_RE = /^[A-Za-z0-9_]{3,20}$/;
  const API_BASE = cfg.apiUrl || (cfg.supabaseUrl ? cfg.supabaseUrl.replace(/\/$/, '') + '/functions/v1/api/v1' : 'https://<your-project>.supabase.co/functions/v1/api/v1');
  const fail = m => { throw new Error(m) };
  const checkSignup = ({ email, password, username }) => {
    if (!USER_RE.test(username || '')) fail('Username: 3 to 20 letters, numbers or _');
    if (!/^\S+@\S+\.\S+$/.test(email || '')) fail('Enter a valid email address');
    if ((password || '').length < 8) fail('Password: at least 8 characters');
  };
  const PAY_BASE = cfg.payUrl || (cfg.supabaseUrl ? cfg.supabaseUrl.replace(/\/$/, '') + '/functions/v1/pay' : '');
  const checkReview = (stars, comment) => {
    if (!(Number.isInteger(stars) && stars >= 1 && stars <= 5)) fail('Give 1 to 5 stars');
    if ((comment || '').length > 500) fail('Keep the review under 500 characters');
  };
  // shipping settings are checked by the same rules as the database (js/shipping.js)
  const cleanShipping = v => v == null ? null : window.BHShip.clean(v);
  const PROFILE_FIELDS = ['username', 'country', 'bio', 'country_code', 'shipping', 'away', 'away_until', 'pickup', 'pickup_info'];
  const PUBLIC_PROFILE_OLD = 'id,username,country,bio,created_at', PUBLIC_PROFILE_R9 = PUBLIC_PROFILE_OLD + ',away,away_until', PUBLIC_PROFILE = PUBLIC_PROFILE_R9 + ',pro,pickup,pickup_info';
  // a column the database does not have yet (binderhub_setup.sql not run again)
  const noCol = e => /column|away|pickup|schema cache/i.test((e && e.message) || '');
  /* store pickup (professional sellers) and lots: the same rules as schema.sql */
  const checkPickup = p => {
    if (p.pickup_info !== undefined) { p.pickup_info = String(p.pickup_info || '').trim() || null; if (p.pickup_info && p.pickup_info.length > 500) fail('Keep the store details under 500 characters') }
    if (p.pickup === true && !p.pickup_info) fail('Write your store address and opening hours');
  };
  const cleanLot = r => {
    const title = String(r.card_name || '').trim().replace(/\s+/g, ' ');
    if (title.length < 3 || title.length > 120) fail('Give the lot a title of 3 to 120 letters');
    const n = +r.lot_cards; if (!(Number.isInteger(n) && n >= 2 && n <= 5000)) fail('A lot holds 2 to 5000 cards');
    const items = [...new Set((Array.isArray(r.lot_items) ? r.lot_items : String(r.lot_items || '').split(/\r?\n/)).map(x => String(x).trim().replace(/^\d+\s*[x×]?\s+/i, '')).filter(Boolean))];
    if (items.length > 300) fail('List up to 300 cards'); if (items.some(x => x.length > 200)) fail('A card name is too long');
    const note = String(r.lot_note || '').trim() || null; if (note && note.length > 2000) fail('Keep the description under 2000 characters');
    if (!['yugioh', 'pokemon', 'magic', 'onepiece', 'dbsfw', 'dbsm'].includes(r.game)) fail('Choose the game');
    if (!(r.photos || []).length) fail('Add at least one photo of the lot');
    const row = { game: r.game, card_key: 'lot:' + crypto.randomUUID().replace(/-/g, '').slice(0, 16), card_name: title, condition: r.condition || 'EX', language: r.language || 'EN',
      price: +(+r.price).toFixed(2), quantity: +r.quantity || 1, accepts_offers: r.accepts_offers !== false, photos: r.photos, lot: true, lot_cards: n, lot_items: items, lot_note: note };
    checkListing(row); return row;
  };
  const TOPICS = ['not_arrived', 'wrong_card', 'condition', 'payment', 'other'];
  const checkSupport = (topic, body) => {
    if (!TOPICS.includes(topic)) fail('Choose what it is about');
    body = (body || '').trim(); if (!body) fail('Write what happened first'); if (body.length > 2000) fail('Keep it under 2,000 characters'); return body;
  };
  const yearAgo = () => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 11); d.setUTCHours(0, 0, 0, 0); return d.toISOString() };
  const cleanTracking = (carrier, number) => {
    number = String(number || '').replace(/\s+/g, '').toUpperCase();
    if (number && !/^[A-Z0-9][A-Z0-9-]{3,39}$/.test(number)) fail('A tracking number has 4 to 40 letters and digits');
    if (number && carrier && !/^[a-z0-9]{2,20}$/.test(carrier)) fail('Choose the carrier from the list');
    return [number ? carrier || null : null, number || null];
  };
  const checkAway = p => {
    if (p.away !== undefined && typeof p.away !== 'boolean') fail('Holiday mode is on or off');
    if (p.away_until != null && !(/^\d{4}-\d{2}-\d{2}$/.test(p.away_until) && !isNaN(Date.parse(p.away_until)))) fail('Choose a date to come back, or none');
  };
  // the same rule as public.seller_away in schema.sql: away, and the return date (if any) is still ahead
  const isAway = p => !!(p && p.away && (!p.away_until || p.away_until > new Date().toISOString().slice(0, 10)));
  const checkCountry = c => { if (c != null && !/^[A-Z]{2}$/.test(c)) fail('Choose a country from the list') };
  let shipFile = null;
  const shipFromFile = () => shipFile || (shipFile = fetch('data/shipping.json').then(r => { if (!r.ok) throw 0; return r.json() })
    .catch(() => { shipFile = null; fail('Could not load the postage table. Check your connection and try again') }));
  const checkPhotos = p => { if (p !== undefined && !(Array.isArray(p) && p.length <= 4 && p.every(x => typeof x === 'string'))) fail('Up to 4 photos a listing') };
  const items_ = items => items.map(i => ({ listing_id: +i.listing_id, qty: +i.qty, ...(i.offer_id ? { offer_id: +i.offer_id } : {}), ...(i.tracked ? { tracked: true } : {}), ...(i.untracked_ok ? { untracked_ok: true } : {}), ...(i.pickup ? { pickup: true } : {}) }));
  /* reporting a listing, saved searches and two-step sign-in: the same rules as report_listing, save_search in schema.sql */
  const REPORTS = ['fake', 'wrong_card', 'photo', 'price', 'offensive', 'other'];
  const checkReport = (reason, body) => {
    if (!REPORTS.includes(reason)) fail('Choose what is wrong');
    body = (body || '').trim(); if (reason === 'other' && !body) fail('Write what is wrong');
    if (body.length > 1000) fail('Keep it under 1,000 characters'); return body || null;
  };
  const cleanSearch = s => {
    const q_ = String(s.q || '').trim(); if (q_.length < 2 || q_.length > 60) fail('Search for 2 to 60 letters first');
    const max = s.max_price === '' || s.max_price == null ? null : +(+s.max_price).toFixed(2);
    if (max !== null && !(max > 0 && max <= 100000)) fail('Write a price above €0');
    return { game: s.game, q: q_, names: [...new Set((s.names || []).filter(n => n && n.length <= 200))].slice(0, 30), set_code: s.set_code || null, max_price: max,
      min_cond: s.min_cond || null, lang: s.lang || null, first_ed: !!s.first_ed };
  };
  const checkCode = c => { c = String(c || '').replace(/\s/g, ''); if (!/^\d{6}$/.test(c)) fail('Type the 6-digit code from your app'); return c };
  const checkMsg = t => { t = (t || '').trim(); if (!t) fail('Write a message first'); if (t.length > 1000) fail('Keep a message under 1,000 characters'); return t };
  // special copies: first edition, signed, altered (sent only when set, so an older database still takes plain listings)
  const FLAGS = ['first_ed', 'signed', 'altered'];
  const LISTING_FIELDS = [...CARD_FIELDS, 'condition', 'language', 'foil', 'price', 'quantity', 'accepts_offers', ...FLAGS];
  const flagsOnly = r => { FLAGS.forEach(k => { if (r[k] !== undefined && typeof r[k] !== 'boolean') fail('First edition, signed and altered are yes or no'); if (!r[k]) delete r[k] }); return r };
  /* postal address and invoice details: the same rules as public.addresses in schema.sql */
  const ADDR_FIELDS = ['name', 'line1', 'line2', 'postcode', 'city', 'company', 'vat_id', 'vat_mode', 'vat_rate', 'inv_note'];
  const cleanAddress = a => {
    const t = k => { const v = String(a[k] ?? '').trim().replace(/\s+/g, ' '); return v || null };
    const r = { name: t('name'), line1: t('line1'), line2: t('line2'), postcode: t('postcode'), city: t('city'), company: t('company'),
      vat_id: t('vat_id') && t('vat_id').replace(/[\s.-]/g, '').toUpperCase(), vat_mode: a.vat_mode || 'none',
      vat_rate: a.vat_rate === '' || a.vat_rate == null ? null : +a.vat_rate, inv_note: t('inv_note') };
    if (!r.name || r.name.length < 2 || r.name.length > 80) fail('Write your full name (2 to 80 characters)');
    if (!r.line1 || r.line1.length < 2 || r.line1.length > 100) fail('Write your street and house number');
    if (r.line2 && r.line2.length > 100) fail('Keep the second address line under 100 characters');
    if (r.postcode && r.postcode.length > 12) fail('A postcode has at most 12 characters');
    if (!r.city || r.city.length > 60) fail('Write your town or city');
    if (r.company && r.company.length > 100) fail('Keep the business name under 100 characters');
    if (r.vat_id && !/^[A-Z]{2}[A-Z0-9]{2,13}$/.test(r.vat_id)) fail('A VAT number starts with the country code, like DE123456789');
    if (!['none', 'incl', 'margin'].includes(r.vat_mode)) fail('Choose how VAT is shown');
    if (r.vat_mode === 'incl' && !(r.vat_rate > 0 && r.vat_rate < 30)) fail('Write the VAT rate, for example 19');
    if (r.vat_mode !== 'incl') r.vat_rate = null; else r.vat_rate = +r.vat_rate.toFixed(2);
    if (r.inv_note && r.inv_note.length > 300) fail('Keep the invoice note under 300 characters');
    return r;
  };
  /* problems with an order */
  const REASONS = ['not_arrived', 'wrong_card', 'condition', 'missing', 'other'];
  const checkProblem = (reason, body, want, photos) => {
    if (!REASONS.includes(reason)) fail('Choose what went wrong');
    body = (body || '').trim(); if (!body) fail('Write what happened first'); if (body.length > 2000) fail('Keep it under 2,000 characters');
    want = +(+want).toFixed(2); if (!(want >= 0.01)) fail('Write the refund you ask for');
    checkPhotos(photos || []); return [body, want];
  };
  const checkNote = n => { n = (n || '').trim(); if (n.length > 1000) fail('Keep it under 1,000 characters'); return n || null };
  const notYet = e => /schema cache|does not exist|Could not find|function|relation/i.test((e && e.message) || '');
  // a seller's short note on a listing
  const cleanLNote = n => { n = String(n || '').trim().replace(/\s+/g, ' '); if (n.length > 200) fail('Keep the note under 200 characters'); return n || null };
  // events at a store: the same rules as public.shop_events in schema.sql
  const EV_KINDS = ['tournament', 'release', 'trade', 'other'];
  const cleanEvent = e => {
    const title = String(e.title || '').trim().replace(/\s+/g, ' ');
    if (title.length < 3 || title.length > 100) fail('Give the event a title of 3 to 100 letters');
    if (!EV_KINDS.includes(e.kind)) fail('Choose what kind of event it is');
    if (e.game && !['yugioh', 'pokemon', 'magic', 'onepiece', 'dbsfw', 'dbsm'].includes(e.game)) fail('Choose the game');
    const t = Date.parse(e.starts_at); if (!t) fail('Choose the date and time');
    if (t < Date.now() - 36e5 || t > Date.now() + 366 * 864e5) fail('Choose a date within the next year');
    const place = String(e.place || '').trim() || null, details = String(e.details || '').trim() || null;
    if (place && place.length > 300) fail('Keep the place under 300 characters');
    if (details && details.length > 1000) fail('Keep the details under 1000 characters');
    const fee = e.fee === '' || e.fee == null ? null : +(+e.fee).toFixed(2); if (fee != null && !(fee >= 0 && fee <= 1000)) fail('The entry fee is 0 to 1000 euros');
    const seats = e.seats === '' || e.seats == null ? null : +e.seats; if (seats != null && !(Number.isInteger(seats) && seats >= 1 && seats <= 1000)) fail('Seats: 1 to 1000');
    return { title, kind: e.kind, game: e.game || null, starts_at: new Date(t).toISOString(), place, details, fee, seats };
  };
  // buying preferences: lowest condition, card languages, seller countries
  const cleanPrefs = p => {
    p = p || {}; const out = {};
    if (p.cond) { if (!['MT', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO'].includes(p.cond)) fail('Choose a condition'); out.cond = p.cond }
    if (p.langs && p.langs.length) out.langs = [...new Set(p.langs)].filter(x => /^[A-Z]{2,3}$/.test(x)).slice(0, 20);
    if (p.from && p.from.length) out.from = [...new Set(p.from)].filter(x => /^[A-Z]{2}$/.test(x)).slice(0, 40);
    return out;
  };
  const checkListing = r => {
    if (!(r.price >= 0.02 && r.price <= 100000)) fail('Price must be between €0.02 and €100,000');
    if (!(Number.isInteger(r.quantity) && r.quantity >= 0 && r.quantity <= 9999)) fail('Quantity must be 0 to 9,999');
  };

  /* ---------------- Supabase ---------------- */
  function supabaseBackend() {
    let sb, me = null, ready, photosOk = null;
    const here = () => location.origin + location.pathname;
    const nice = e => {
      const m = (e && e.message) || String(e);
      if (/Invalid login credentials/i.test(m)) return new Error('Wrong email or password');
      if (/already registered|already exists/i.test(m)) return new Error('An account with this email already exists');
      if (/Email not confirmed/i.test(m)) return new Error('Confirm your email first: check your inbox for the link');
      if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return new Error('Could not reach the server. Check your connection and try again');
      if (/rate limit/i.test(m)) return new Error('Too many tries. Wait a minute and try again');
      if (/'(first_ed|signed|altered)' column/.test(m)) return new Error('First edition, signed and altered can be used after the next site update');
      return new Error(m.replace(/^.*?exception:\s*/i, ''));
    };
    const q = async p => { const { data, error } = await p; if (error) throw nice(error); return data };
    const uid = () => me ? me.id : fail('Sign in first');
    function load() {
      return ready || (ready = new Promise((res, rej) => {
        if (window.supabase) return res();
        const s = document.createElement('script');
        s.src = 'vendor/supabase.js'; s.onload = res; s.onerror = () => rej(new Error('Could not load the sign-in library'));
        document.head.appendChild(s);
      }).then(() => {
        sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { auth: { persistSession: true, detectSessionInUrl: true, flowType: 'pkce' } });
      }));
    }
    // the payments service (supabase/functions/pay) is called with the signed-in user's token
    async function pay(path, body) {
      const { data } = await sb.auth.getSession();
      if (!data.session) fail('Sign in first');
      let r;
      try {
        r = await fetch(PAY_BASE + path, { method: 'POST', headers: { Authorization: 'Bearer ' + data.session.access_token, apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      } catch (e) { fail('Could not reach the payment service. Check your connection and try again') }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) fail(j.error || 'The payment service answered ' + r.status);
      return j;
    }
    const api = {
      mode: 'supabase', LANGS, providers: cfg.providers || [], apiBase: API_BASE, payments: !!cfg.payments, feePercent: cfg.feePercent ?? 3,
      async init(onChange) {
        await load();
        sb.auth.onAuthStateChange((ev, session) => {
          const was = me && me.id; me = session ? { id: session.user.id, email: session.user.email } : null;
          setTimeout(() => onChange(ev, me, was !== (me && me.id)), 0);
        });
        const { data } = await sb.auth.getSession();
        me = data.session ? { id: data.session.user.id, email: data.session.user.email } : null;
        return me;
      },
      user: () => me,
      async usernameFree(username) {
        const rows = await q(sb.from('profiles').select('id').ilike('username', username.replace(/[\\%_]/g, '\\$&')).limit(1));
        return !rows.length;
      },
      async signUp(f) {
        checkSignup(f); await load();
        if (!(await api.usernameFree(f.username))) fail('That username is taken');
        const data = await q(sb.auth.signUp({ email: f.email, password: f.password, options: { data: { username: f.username }, emailRedirectTo: here() } }));
        return { needsConfirm: !data.session };
      },
      async signIn({ email, password }) { await load(); await q(sb.auth.signInWithPassword({ email, password })) },
      async signOut() { await q(sb.auth.signOut()) },
      /* Google or Facebook: leaves the page, and comes back signed in */
      async signInWith(provider) {
        if (!api.providers.includes(provider)) fail('This sign-in option is not switched on');
        await load(); await q(sb.auth.signInWithOAuth({ provider, options: { redirectTo: here() } }));
      },
      async resetPassword(email) { await load(); await q(sb.auth.resetPasswordForEmail(email, { redirectTo: here() + '?auth=recovery' })) },
      async setPassword(password) { if ((password || '').length < 8) fail('Password: at least 8 characters'); await q(sb.auth.updateUser({ password })) },
      async profile() { return q(sb.from('profiles').select('*').eq('id', uid()).single()) },
      async saveProfile(p) {
        if (p.username !== undefined && !USER_RE.test(p.username)) fail('Username: 3 to 20 letters, numbers or _');
        checkCountry(p.country_code); checkAway(p);
        const row = pick(p, PROFILE_FIELDS); if ('shipping' in row) row.shipping = cleanShipping(row.shipping); checkPickup(row);
        try { return await q(sb.from('profiles').update(row).eq('id', uid()).select().single()) }
        catch (e) { if (/duplicate|unique/i.test(e.message)) fail('That username is taken'); if ('pickup' in row && /pickup/i.test(e.message) && /column|schema/i.test(e.message)) fail('Store pickup starts with the next site update'); throw e }
      },
      async cardListings(game, key) {
        const get = f => q(sb.from('listings').select('*, seller:profiles(' + f + ')').eq('game', game).eq('card_key', key).eq('status', 'active').gt('quantity', 0).order('price').limit(50));
        return get('username,country,pro,pickup').catch(e => { if (!noCol(e)) throw e; return get('username,country') });
      },
      /* stores with pickup, events at stores, buying preferences */
      async stores() {
        try { return await q(sb.from('profiles').select('id,username,country,country_code,pickup_info,created_at').eq('pro', true).eq('pickup', true).order('username').limit(1000)) }
        catch (e) { if (noCol(e)) return []; throw e }
      },
      async events(seller) {
        let qq = sb.from('shop_events').select('*, seller:profiles(username,country,country_code,pickup_info)').gte('starts_at', new Date(Date.now() - 3 * 36e5).toISOString()).order('starts_at').limit(300);
        if (seller) qq = qq.eq('seller_id', seller);
        try { return await q(qq) } catch (e) { if (notYet(e)) return []; throw e }
      },
      async addEvent(e) { const row = { ...cleanEvent(e), seller_id: uid() }; try { return await q(sb.from('shop_events').insert(row).select().single()) } catch (x) { if (notYet(x)) fail('Events start with the next site update'); throw x } },
      async removeEvent(id) { await q(sb.from('shop_events').delete().eq('id', id).eq('seller_id', uid())) },
      async buyPrefs() { if (!me) return null; try { const r = await q(sb.from('buy_prefs').select('prefs').eq('user_id', uid()).maybeSingle()); return r ? r.prefs : null } catch (e) { return null } },
      async saveBuyPrefs(p) { const prefs = cleanPrefs(p); try { await q(sb.from('buy_prefs').upsert({ user_id: uid(), prefs })) } catch (e) { if (!notYet(e)) throw e } return prefs },
      /* lots: newest first per game; the lots that list a card; one listing with its seller */
      async lots(game) {
        try { return await q(sb.from('listings').select('*, seller:profiles(username,country,pro,pickup)').eq('game', game).eq('lot', true).eq('status', 'active').gt('quantity', 0).order('created_at', { ascending: false }).limit(200)) }
        catch (e) { if (noCol(e)) return []; throw e }
      },
      async lotsWith(game, name) {
        try { return await q(sb.from('listings').select('id,card_name,lot_cards,price,photos,seller_id').eq('game', game).eq('lot', true).eq('status', 'active').gt('quantity', 0).contains('lot_items', [name]).order('price').limit(10)) }
        catch (e) { return [] }
      },
      async listing(id) {
        const get = f => q(sb.from('listings').select('*, seller:profiles(' + f + ')').eq(String(id).startsWith('lot:') ? 'card_key' : 'id', String(id).startsWith('lot:') ? String(id) : +id).limit(1).maybeSingle());
        return get('username,country,pro,pickup,pickup_info').catch(e => { if (!noCol(e)) throw e; return get('username,country') });
      },
      async addLot(r) { const row = { ...cleanLot(r), seller_id: uid() }; try { return await q(sb.from('listings').insert(row).select().single()) } catch (e) { if (noCol(e)) fail('Lots start with the next site update'); throw e } },
      /* browse categories */
      /* owner dashboard: only accounts in the admins table (the database refuses everyone else) */
      async relay(action,p) { uid(); return q(sb.rpc('relay',{p_action:action,p})) },
      async traidRequest(p) { uid(); return q(sb.rpc('relay',{p_action:'traid_request',p})) },
      async isAdmin() { if (!uid()) return false; try { return !!(await q(sb.rpc('is_admin'))) } catch (e) { return false } },
      async adminStats(days) { return q(sb.rpc('admin_stats', { p_days: days })) },
      async adminSupport(status) { return q(sb.rpc('admin_support', { p_status: status || null })) },
      async adminSetSupport(id, status) { await q(sb.rpc('admin_set_support', { p_id: +id, p_status: status })) },
      async contactSupport(orderId, topic, body) { uid(); body = checkSupport(topic, body); return q(sb.rpc('contact_support', { p_order: orderId ? +orderId : null, p_topic: topic, p_body: body })) },
      // the seller's order lines of the last 12 months (this month included), for Sales stats
      async salesHistory() {
        const me_ = uid(), out = [];
        for (let from = 0; from < 20000; from += 1000) {
          const rows = await q(sb.from('orders').select('id,game,card_key,card_name,set_code,number,condition,quantity,unit_price,total,status,created_at,buyer_id,buyer:profiles!orders_buyer_id_fkey(country)')
            .eq('seller_id', me_).gte('created_at', yearAgo()).order('id').range(from, from + 999));
          out.push(...rows.map(r => ({ ...r, unit_price: +r.unit_price, total: +r.total }))); if (rows.length < 1000) break;
        }
        return out;
      },
      /* cheapest offer and number of offers for up to 300 printings: {card_key: {min, offers, copies}} */
      async offerSummary(game, keys) {
        const rows = await q(sb.rpc('offer_summary', { p_game: game, p_keys: keys.slice(0, 300) }));
        return Object.fromEntries(rows.map(r => [r.card_key, { min: +r.min_price, offers: r.offers, copies: r.copies, ao: r.offerable ?? null }]))
      },
      async popular(game) { return (await q(sb.rpc('popular_cards', { p_game: game, p_days: 30, p_limit: 48 }))).map(r => ({ ...r, score: +r.score })) },
      async recentListings(game, limit) {
        return q(sb.from('listings').select('*, seller:profiles(username,country)').eq('game', game).eq('status', 'active').gt('quantity', 0)
          .order('created_at', { ascending: false }).limit(Math.min(+limit || 200, 500)));
      },
      async myListings() { return q(sb.from('listings').select('*').eq('seller_id', uid()).neq('status', 'removed').order('created_at', { ascending: false }).limit(1000)) },
      async addListing(r) {
        const row = flagsOnly({ ...pick(r, LISTING_FIELDS), seller_id: uid() });
        if (r.photos && r.photos.length) row.photos = r.photos; const nt = cleanLNote(r.note); if (nt) row.note = nt;
        checkListing(row); checkPhotos(row.photos);
        return q(sb.from('listings').insert(row).select().single()).catch(e => { if (nt && noCol(e)) fail('Listing notes start with the next site update'); throw e });
      },
      // many listings in one go (bulk listing): checked first, then sent 100 at a time
      async addListings(rows) {
        const me_ = uid(), all = rows.map(r => { const row = flagsOnly({ ...pick(r, LISTING_FIELDS), seller_id: me_ }); checkListing(row); return row });
        // one insert needs the same columns on every row
        const used = FLAGS.filter(k => all.some(x => x[k])); all.forEach(x => used.forEach(k => { x[k] = !!x[k] }));
        let n = 0; for (let i = 0; i < all.length; i += 100) { await q(sb.from('listings').insert(all.slice(i, i + 100))); n += Math.min(100, all.length - i) }
        return n;
      },
      async updateListing(id, p) {
        const row = pick(p, ['price', 'quantity', 'photos', 'accepts_offers', 'note']); if ('note' in row) row.note = cleanLNote(row.note);
        checkListing({ price: 1, quantity: 1, ...row }); checkPhotos(row.photos);
        return q(sb.from('listings').update(row).eq('id', id).select().single()).catch(e => { if ('note' in row && noCol(e)) fail('Listing notes start with the next site update'); throw e });
      },
      /* listing photos: the public bucket "listing-photos", each seller in their own folder, a small copy ("_t") next to each */
      photoUrl(p, small) {
        if (/^data:/.test(p)) return p;
        const path = small ? p.replace(/\.(webp|jpg)$/, '_t.$1') : p;
        return cfg.supabaseUrl.replace(/\/$/, '') + '/storage/v1/object/public/listing-photos/' + path.split('/').map(encodeURIComponent).join('/');
      },
      async photosReady() {
        if (photosOk == null) photosOk = load().then(() => q(sb.from('listings').select('photos').limit(1))).then(() => true, () => false);
        return photosOk;
      },
      async uploadPhoto(img) {
        const name = uid() + '/' + crypto.randomUUID().replace(/-/g, '').slice(0, 20) + '.' + img.ext, type = img.ext === 'webp' ? 'image/webp' : 'image/jpeg';
        const up = (path, blob) => q(sb.storage.from('listing-photos').upload(path, blob, { contentType: type, cacheControl: '31536000', upsert: false }));
        await up(name, img.full); await up(name.replace(/\.(webp|jpg)$/, '_t.$1'), img.small);
        return name;
      },
      async deletePhotos(paths) {
        const all = (paths || []).filter(p => !/^data:/.test(p)).flatMap(p => [p, p.replace(/\.(webp|jpg)$/, '_t.$1')]);
        if (all.length) try { await sb.storage.from('listing-photos').remove(all) } catch (e) { }
      },
      /* which notifications also come by email, and in which language (null: the database has no such table yet) */
      emails: !!cfg.emails,
      async mailPrefs() {
        const get = f => q(sb.from('notify_prefs').select(f).eq('user_id', uid()).maybeSingle());
        // email_digest: null when the database has no weekly email yet
        try { return { email_alerts: true, email_orders: true, email_digest: true, lang: null, ...((await get('email_alerts,email_orders,email_digest,lang')) || {}) } }
        catch (e) { try { return { email_alerts: true, email_orders: true, lang: null, ...((await get('email_alerts,email_orders,lang')) || {}), email_digest: null } } catch (x) { return null } }
      },
      async saveMailPrefs(p) { await q(sb.from('notify_prefs').upsert({ ...pick(p, ['email_alerts', 'email_orders', 'email_digest', 'lang']), user_id: uid() })) },
      async digestPreview() { try { return await q(sb.rpc('digest_preview')) } catch (e) { if (notYet(e)) fail('The weekly email starts with the next site update'); throw e } },
      /* postal address: undefined while the database has no addresses yet */
      async address() {
        try { return await q(sb.from('addresses').select('*').eq('user_id', uid()).maybeSingle()) } catch (e) { if (notYet(e)) return undefined; throw e }
      },
      async saveAddress(a) {
        const r = cleanAddress(a);
        try { return await q(sb.from('addresses').upsert({ ...r, user_id: uid() }).select().single()) } catch (e) { if (notYet(e)) fail('Addresses can be saved after the next site update'); throw e }
      },
      /* problems with an order (both sides see their own) */
      async problems() {
        try { return await q(sb.from('order_problems').select('*').or(`buyer_id.eq.${uid()},seller_id.eq.${uid()}`).order('created_at', { ascending: false }).limit(300)) } catch (e) { if (notYet(e)) return []; throw e }
      },
      async reportProblem(orderId, reason, body, want, photos) {
        const [b, w] = checkProblem(reason, body, want, photos);
        try { return await q(sb.rpc('report_problem', { p_order: +orderId, p_reason: reason, p_body: b, p_want: w, p_photos: photos || [] })) } catch (e) { if (notYet(e)) fail('Problems can be reported after the next site update. Use Contact support for now'); throw e }
      },
      async answerProblem(id, accept, note) { return q(sb.rpc('answer_problem', { p_id: +id, p_accept: !!accept, p_note: checkNote(note) })) },
      async escalateProblem(id) { return q(sb.rpc('escalate_problem', { p_id: +id })) },
      async closeProblem(id) { return q(sb.rpc('close_problem', { p_id: +id })) },
      async adminProblems(status) { try { return await q(sb.rpc('admin_problems', { p_status: status || 'active' })) } catch (e) { if (notYet(e)) return []; throw e } },
      async adminDecideProblem(id, refund, note) { return q(sb.rpc('admin_decide_problem', { p_id: +id, p_refund: +(+refund).toFixed(2), p_note: checkNote(note) })) },
      /* invoices: one per parcel, made the first time either side opens it */
      async invoice(orderId) { try { return await q(sb.rpc('issue_invoice', { p_order: +orderId })) } catch (e) { if (notYet(e)) fail('Invoices start with the next site update'); throw e } },
      async removeListing(id) { await q(sb.from('listings').update({ status: 'removed' }).eq('id', id)) },
      async wishlist() { return q(sb.from('wishlist').select('*').eq('user_id', uid()).order('created_at', { ascending: false })) },
      async addWish(r) { await q(sb.from('wishlist').upsert({ ...pick(r, [...CARD_FIELDS, 'max_price']), user_id: uid() })) },
      async updateWish(game, key, p) { await q(sb.from('wishlist').update(pick(p, ['max_price'])).eq('user_id', uid()).eq('game', game).eq('card_key', key)) },
      async removeWish(game, key) { await q(sb.from('wishlist').delete().eq('user_id', uid()).eq('game', game).eq('card_key', key)) },
      async lowest(items) {
        const out = {}, by = {};
        items.forEach(w => (by[w.game] = by[w.game] || []).push(w.card_key));
        for (const [g, keys] of Object.entries(by)) for (let i = 0; i < keys.length; i += 80) {
          const rows = await q(sb.from('listings').select('card_key,price').eq('game', g).in('card_key', keys.slice(i, i + 80)).eq('status', 'active').gt('quantity', 0));
          rows.forEach(r => { const k = g + '|' + r.card_key; if (!(out[k] <= r.price)) out[k] = +r.price });
        }
        return out;
      },
      async buy(id, qty) { return q(sb.rpc('buy_listing', { p_listing: id, p_qty: qty })) },
      // the whole cart in one step: every card or none, one parcel (and one postage) per seller
      async buyCart(items) { return q(sb.rpc('buy_cart', { p_items: items_(items) })) },
      /* price offers: buyer offers, seller answers; an accepted one is bought at its price within 48 hours */
      async makeOffer(listingId, qty, price) { uid(); return q(sb.rpc('make_offer', { p_listing: +listingId, p_qty: +qty, p_price: +price })) },
      async answerOffer(id, accept) { return q(sb.rpc('answer_offer', { p_offer: +id, p_accept: !!accept })) },
      async withdrawOffer(id) { await q(sb.rpc('withdraw_offer', { p_offer: +id })) },
      async myOffers() {
        uid(); return q(sb.from('offers').select('*, buyer:profiles!offers_buyer_id_fkey(username), seller:profiles!offers_seller_id_fkey(username), listing:listings(id,price,quantity,status,condition,language,foil,set_name,set_code,number,version,game,card_key,card_name,seller_id)')
          .order('created_at', { ascending: false }).limit(200));
      },
      /* messages about an order: one conversation per parcel (the first order of its ship group) */
      async thread(orderId) {
        const me_ = uid(), sel = '*, buyer:profiles!orders_buyer_id_fkey(username), seller:profiles!orders_seller_id_fkey(username)';
        const o = await q(sb.from('orders').select(sel).eq('id', +orderId).maybeSingle()); if (!o) fail('Order not found');
        const os = o.ship_group ? await q(sb.from('orders').select(sel).eq('ship_group', o.ship_group).order('id')) : [o];
        const root = Math.min(...os.map(x => x.id)), msgs = await q(sb.from('messages').select('*').eq('order_id', root).order('id').limit(500));
        return { root, orders: os, msgs, role: o.buyer_id === me_ ? 'buyer' : 'seller', other: o.buyer_id === me_ ? o.seller?.username : o.buyer?.username };
      },
      async sendMessage(orderId, body) { return q(sb.rpc('send_message', { p_order: +orderId, p_body: checkMsg(body) })) },
      async readMessages(orderId) { try { await q(sb.rpc('read_messages', { p_order: +orderId })) } catch (e) { } },
      async unreadMessages() {
        if (!me) return {}; let rows = [];
        try { rows = await q(sb.from('messages').select('order_id').is('read_at', null).neq('sender_id', me.id).limit(1000)) } catch (e) { return {} }
        const out = {}; rows.forEach(r => out[r.order_id] = (out[r.order_id] || 0) + 1); return out;
      },
      // the postal presets the database charges by (falls back to the file before shipping_data.sql is loaded)
      async shipData() {
        await load();
        const { data } = await sb.from('shipping_data').select('data').maybeSingle();
        return data ? data.data : shipFromFile();
      },
      async shipProfiles(ids) {
        ids = [...new Set(ids)].filter(Boolean).slice(0, 1000); const out = {};
        for (let i = 0; i < ids.length; i += 100) {
          const get = f => q(sb.from('profiles').select(f).in('id', ids.slice(i, i + 100)));
          (await get('id,country_code,shipping,pro,pickup,pickup_info').catch(e => { if (!noCol(e)) throw e; return get('id,country_code,shipping') }))
            .forEach(p => out[p.id] = { country: p.country_code, shipping: p.shipping, pickup: !!(p.pro && p.pickup), pickup_info: p.pickup_info || null });
        }
        return out;
      },
      async purchases() { return q(sb.from('orders').select('*, seller:profiles!orders_seller_id_fkey(username,country), review:reviews(stars,comment), payment:payments(checkout_url,status,expires_at)').eq('buyer_id', uid()).order('created_at', { ascending: false }).limit(500)) },
      async sales() { return q(sb.from('orders').select('*, buyer:profiles!orders_buyer_id_fkey(username,country)').eq('seller_id', uid()).order('created_at', { ascending: false }).limit(500)) },
      async setStatus(id, status) { return q(sb.rpc('set_order_status', { p_order: id, p_status: status })) },
      async setTracking(id, carrier, number) { const [c, n] = cleanTracking(carrier, number); return q(sb.rpc('set_tracking', { p_order: +id, p_carrier: c, p_number: n })) },
      async listKeys() { uid(); return q(sb.from('api_keys').select('id,name,prefix,scopes,third_party,created_at,last_used_at').is('revoked_at', null).order('created_at', { ascending: false })) },
      async createKey(name, scopes, thirdParty) { uid(); return q(sb.rpc('create_api_key', { p_name: name, p_scopes: scopes, p_third_party: !!thirdParty })) },
      async revokeKey(id) { await q(sb.rpc('revoke_api_key', { p_id: id })) },
      /* cart and decks */
      async listingsByIds(ids) {
        ids = [...new Set(ids)].map(Number).filter(Number.isInteger).slice(0, 500); const out = [];
        for (let i = 0; i < ids.length; i += 100) out.push(...await q(sb.from('listings').select('*, seller:profiles(username,country)').in('id', ids.slice(i, i + 100)).eq('status', 'active')));
        return out;
      },
      async offersForKeys(game, keys) {
        keys = [...new Set(keys)].slice(0, 1000); const out = [];
        for (let i = 0; i < keys.length; i += 100) out.push(...await q(sb.from('listings').select('*, seller:profiles(username,country)').eq('game', game).in('card_key', keys.slice(i, i + 100)).eq('status', 'active').gt('quantity', 0).order('price').limit(5000)));
        return out.map(l => ({ ...l, price: +l.price }));
      },
      /* following shops */
      async following() { const me_ = uid(); return q(sb.from('follows').select('seller_id, created_at, seller:profiles!follows_seller_id_fkey(username,country,away,away_until)').eq('user_id', me_).order('created_at', { ascending: false })) },
      async follow(sellerId) { const me_ = uid(); if (sellerId === me_) fail('That is your own shop'); try { await q(sb.from('follows').insert({ seller_id: sellerId })) } catch (e) { if (!/duplicate|unique/i.test(e.message)) throw e } },
      async unfollow(sellerId) { const me_ = uid(); await q(sb.from('follows').delete().eq('user_id', me_).eq('seller_id', sellerId)) },
      async followerCount(sellerId) { return q(sb.rpc('follower_count', { p_seller: sellerId })) },
      async offersForNames(game, names) {
        names = [...new Set(names)]; const out = [];
        for (let i = 0; i < names.length; i += 300) {
          const rows = await q(sb.rpc('offers_for_names', { p_game: game, p_names: names.slice(i, i + 300) }));
          rows.forEach(r => out.push({ ...r, price: +r.price, seller: { username: r.seller_username, country: r.seller_country } }));
        }
        return out;
      },
      /* ratings */
      async sellerStats(ids) {
        const out = {}; ids = [...new Set(ids)].filter(Boolean).slice(0, 200);
        if (!ids.length) return out;
        (await q(sb.rpc('seller_stats', { p_ids: ids }))).forEach(r => out[r.seller_id] = { rating: r.rating === null ? null : +r.rating, ratings: r.ratings, sales: r.sales, shipped: r.shipped || 0, ship_days: r.ship_days == null ? null : +r.ship_days });
        return out;
      },
      async sellerReviews(id) { return q(sb.from('reviews').select('stars,comment,created_at,card_name,buyer:profiles!reviews_buyer_id_fkey(username)').eq('seller_id', id).order('created_at', { ascending: false }).limit(50)) },
      async sellerProfile(id) { const get = f => q(sb.from('profiles').select(f).eq('id', id).single()); return get(PUBLIC_PROFILE).catch(e => { if (!noCol(e)) throw e; return get(PUBLIC_PROFILE_R9) }).catch(e => { if (!noCol(e)) throw e; return get(PUBLIC_PROFILE_OLD) }) },
      async sellerByName(name) {
        if (!USER_RE.test(name || '')) return null; const get = f => q(sb.from('profiles').select(f).ilike('username', name.replace(/_/g, '\\_')).maybeSingle());
        // a database without holiday mode yet (binderhub_setup.sql not run again) has no away columns
        return get(PUBLIC_PROFILE).catch(e => { if (!noCol(e)) throw e; return get(PUBLIC_PROFILE_R9) }).catch(e => { if (!noCol(e)) throw e; return get(PUBLIC_PROFILE_OLD) });
      },
      async sellerListings(id) { return q(sb.from('listings').select('*').eq('seller_id', id).eq('status', 'active').gt('quantity', 0).order('created_at', { ascending: false }).limit(500)) },
      async leaveReview(orderId, stars, comment) { checkReview(stars, comment); return q(sb.rpc('leave_review', { p_order: orderId, p_stars: stars, p_comment: comment || '' })) },
      /* the seller rates the buyer; buyer ratings are public */
      async rateBuyer(orderId, stars, comment) { checkReview(stars, comment); try { return await q(sb.rpc('rate_buyer', { p_order: +orderId, p_stars: stars, p_comment: comment || '' })) } catch (e) { if (notYet(e)) fail('Buyer ratings start with the next site update'); throw e } },
      async buyerReviewsGiven() { try { return await q(sb.from('buyer_reviews').select('order_id,stars,comment').eq('seller_id', uid())) } catch (e) { return [] } },
      async buyerStats(ids) {
        const out = {}; ids = [...new Set(ids)].filter(Boolean).slice(0, 200);
        if (!ids.length) return out;
        try { (await q(sb.rpc('buyer_stats', { p_ids: ids }))).forEach(r => out[r.buyer_id] = { rating: r.rating === null ? null : +r.rating, ratings: r.ratings, parcels: r.parcels }) } catch (e) { }
        return out;
      },
      async buyerReviews(id) { try { return await q(sb.from('buyer_reviews').select('stars,comment,created_at,seller:profiles!buyer_reviews_seller_id_fkey(username)').eq('buyer_id', id).order('created_at', { ascending: false }).limit(50)) } catch (e) { return [] } },
      /* blocking members */
      async blocks() { if (!me) return []; try { return await q(sb.from('blocks').select('blocked_id, created_at, member:profiles!blocks_blocked_id_fkey(username)').eq('blocker_id', uid()).order('created_at', { ascending: false })) } catch (e) { if (notYet(e)) return undefined; throw e } },
      async block(id) { const me_ = uid(); if (id === me_) fail('That is you'); try { await q(sb.from('blocks').insert({ blocked_id: id })) } catch (e) { if (notYet(e)) fail('Blocking starts with the next site update'); if (!/duplicate|unique/i.test(e.message)) throw e } },
      async unblock(id) { await q(sb.from('blocks').delete().eq('blocker_id', uid()).eq('blocked_id', id)) },
      /* reporting a listing; the owner decides */
      async reportListing(id, reason, body) { uid(); body = checkReport(reason, body); try { return await q(sb.rpc('report_listing', { p_listing: +id, p_reason: reason, p_body: body })) } catch (e) { if (notYet(e)) fail('Reports start with the next site update. Use Contact support for now'); throw e } },
      async adminReports(status) { try { return await q(sb.rpc('admin_reports', { p_status: status || 'open' })) } catch (e) { if (notYet(e)) return undefined; throw e } },
      async adminDecideReport(listingId, remove, note) { return q(sb.rpc('admin_decide_report', { p_listing: +listingId, p_remove: !!remove, p_note: (note || '').trim().slice(0, 300) || null })) },
      /* saved searches */
      async savedSearches() { if (!me) return []; try { return await q(sb.from('saved_searches').select('*').eq('user_id', uid()).order('created_at', { ascending: false })) } catch (e) { if (notYet(e)) return undefined; throw e } },
      async saveSearch(s) { uid(); const c = cleanSearch(s); try { return await q(sb.rpc('save_search', { p_game: c.game, p_q: c.q, p_names: c.names, p_set: c.set_code, p_max: c.max_price, p_cond: c.min_cond, p_lang: c.lang, p_first_ed: c.first_ed })) } catch (e) { if (notYet(e)) fail('Saved searches start with the next site update'); throw e } },
      async deleteSearch(id) { await q(sb.from('saved_searches').delete().eq('id', +id).eq('user_id', uid())) },
      /* two-step sign-in with an authenticator app (Supabase Auth TOTP) */
      async mfaStatus() {
        if (!me) return { on: false, needCode: false };
        const f = await q(sb.auth.mfa.listFactors()), a = await q(sb.auth.mfa.getAuthenticatorAssuranceLevel());
        const v = (f.totp || []).filter(x => x.status === 'verified');
        return { on: !!v.length, factorId: v.length ? v[0].id : null, needCode: !!(a && a.nextLevel === 'aal2' && a.currentLevel !== 'aal2') };
      },
      async mfaEnroll() {
        uid(); const f = await q(sb.auth.mfa.listFactors());
        for (const x of (f.all || []).filter(x => x.status !== 'verified')) await sb.auth.mfa.unenroll({ factorId: x.id });
        const d = await q(sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Binderhub ' + new Date().toISOString().slice(0, 16) }));
        return { id: d.id, qr: d.totp.qr_code, secret: d.totp.secret, uri: d.totp.uri };
      },
      async mfaVerify(factorId, code) { code = checkCode(code); try { await q(sb.auth.mfa.challengeAndVerify({ factorId, code })) } catch (e) { if (/invalid|expired/i.test(e.message)) fail('That code is wrong or too old. Try the newest one'); throw e } },
      async mfaCode(code) { const s_ = await api.mfaStatus(); if (!s_.factorId) fail('Two-step sign-in is off'); await api.mfaVerify(s_.factorId, code) },
      async mfaDisable(code) { const s_ = await api.mfaStatus(); if (!s_.factorId) return; await api.mfaVerify(s_.factorId, code); await q(sb.auth.mfa.unenroll({ factorId: s_.factorId })) },
      /* notifications */
      async notifications() { uid(); return q(sb.from('notifications').select('*').order('created_at', { ascending: false }).limit(30)) },
      async markRead() { await q(sb.from('notifications').update({ read_at: new Date().toISOString() }).eq('user_id', uid()).is('read_at', null)) },
      async clearNotifications() { await q(sb.from('notifications').delete().eq('user_id', uid())) },
      /* payments: checkout leaves the page for Stripe, and comes back to Purchases */
      async checkout(items) { return pay('/checkout', { items: items_(items) }) },
      async connectPayouts() { return pay('/connect') },
      async payoutStatus() { return pay('/connect/status') },
      async runJobs() { try { await pay('/jobs') } catch (e) { } },
    };
    return api;
  }

  /* ---------------- Demo: this browser only ---------------- */
  function demoBackend() {
    const DB = 'bh-demo-db', SES = 'bh-demo-session';
    const read = () => { try { return JSON.parse(localStorage.getItem(DB)) || null } catch (e) { return null } };
    let db = read() || { seq: 1, users: [], listings: [], wishlist: [], orders: [] };
    const eur = n => '€' + Number(n).toFixed(2);
    // the same notifications the database makes (see notify_wishlist and notify_order in schema.sql)
    function note(user_id, kind, ref, title, body, link) {
      db.notes = db.notes || [];
      db.notes.push({ id: db.seq++, user_id, kind, ref, title, body, link, created_at: now(), read_at: null });
      if (db.notes.length > 2000) db.notes = db.notes.slice(-2000);
    }
    // the same as notify_followers in schema.sql: one open notification per follower and shop, counting up
    function followAlerts(ls) {
      const by = new Map(); ls.filter(l => l.status === 'active' && l.quantity > 0).forEach(l => { if (!by.has(l.seller_id)) by.set(l.seller_id, []); by.get(l.seller_id).push(l) });
      for (const [sid, xs] of by) {
        if (away(sid)) continue; const u = db.users.find(x => x.id === sid); if (!u) continue; const link = 'seller/' + u.username;
        const say = (n, names) => [u.username + (n === 1 ? ' listed a new card' : ' listed ' + n + ' new cards'), names.slice(0, 3).join(', ') + (n > 3 ? ' …' : '')];
        for (const f of (db.follows || []).filter(f => f.seller_id === sid)) {
          const open = (db.notes || []).find(n => n.user_id === f.user_id && n.kind === 'follow' && n.link === link && !n.read_at);
          if (open) { const since = db.listings.filter(l => l.seller_id === sid && l.status === 'active' && l.created_at >= open.created_at).sort((a, b) => b.id - a.id); [open.title, open.body] = say(since.length, since.map(l => l.card_name)) }
          else { const r = [...xs].sort((a, b) => b.id - a.id); const [t, b] = say(r.length, r.map(l => l.card_name)); note(f.user_id, 'follow', null, t, b, link) }
        }
      }
    }
    function wishAlerts(l, old) {
      if (l.status !== 'active' || l.quantity < 1 || away(l.seller_id)) return;
      if (old && !(l.price < old.price || old.quantity < 1 || old.status !== 'active')) return;
      const day = Date.now() - 864e5;
      db.wishlist.filter(w => w.game === l.game && w.card_key === l.card_key && w.user_id !== l.seller_id && (w.max_price == null || l.price <= w.max_price))
        .filter(w => !(db.notes || []).some(n => n.user_id === w.user_id && n.kind === 'wish' && n.ref === l.id && Date.parse(n.created_at) > day))
        .forEach(w => note(w.user_id, 'wish', l.id, l.card_name + ' is for sale', `${l.quantity}× ${l.condition} ${l.language} at ${eur(l.price)}` + (l.set_name ? ' · ' + l.set_name : ''), 'card:' + l.game + '|' + l.card_key));
    }
    const blockedDemo = (a, b) => (db.blocks || []).some(x => (x.blocker_id === a && x.blocked_id === b) || (x.blocker_id === b && x.blocked_id === a));
    const CR = ['MT', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO'];
    // the same as notify_searches in schema.sql
    function searchAlerts(l, old) {
      if (l.status !== 'active' || l.quantity < 1 || away(l.seller_id)) return;
      if (old && !(l.price < old.price || old.quantity < 1 || old.status !== 'active')) return;
      const half = Date.now() - 18e5;
      (db.searches || []).filter(x => x.game === l.game && x.user_id !== l.seller_id && ((x.names || []).includes(l.card_name) || l.card_name.toLowerCase().includes(x.q.toLowerCase()))
        && (!x.set_code || l.set_code === x.set_code) && (x.max_price == null || l.price <= x.max_price) && (!x.min_cond || CR.indexOf(l.condition) <= CR.indexOf(x.min_cond))
        && (!x.lang || l.language === x.lang) && (!x.first_ed || l.first_ed) && !blockedDemo(x.user_id, l.seller_id)
        && !(db.notes || []).some(n => n.user_id === x.user_id && n.kind === 'search' && n.ref === x.id && Date.parse(n.created_at) > half))
        .forEach(x => note(x.user_id, 'search', x.id, `Found for "${x.q}": ${l.card_name}`, `${l.quantity}× ${l.condition} ${l.language} at ${eur(l.price)}` + (l.set_name ? ' · ' + l.set_name : ''), 'find/' + x.id));
    }
    // authenticator app codes (RFC 6238, 30 seconds, 6 digits): the demo checks them itself
    const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const b32 = n => { const b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => B32[x & 31]).join('') };
    async function totp(secret, step) {
      let bits = ''; for (const c of secret) bits += B32.indexOf(c).toString(2).padStart(5, '0');
      const key = new Uint8Array(Math.floor(bits.length / 8)).map((_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2));
      const msg = new Uint8Array(8); let t = step; for (let i = 7; i >= 0; i--) { msg[i] = t & 255; t = Math.floor(t / 256) }
      const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
      const h = new Uint8Array(await crypto.subtle.sign('HMAC', k, msg)), o = h[19] & 15;
      return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
    }
    async function codeOk(secret, code) { const st = Math.floor(Date.now() / 30000); for (const d of [0, -1, 1]) if (await totp(secret, st + d) === code) return true; return false }
    const AAL = 'bh-demo-aal';
    const aal2 = () => { try { return localStorage.getItem(AAL) === (me && me.id) } catch (e) { return false } };
    function orderNote(o, actor) {
      const what = o.quantity + '× ' + o.card_name, body = `Order #${o.id} · ${eur(o.total)}`;
      if (o.status === 'placed') note(o.seller_id, 'order', o.id, 'New order: ' + what, body, 'orders');
      else if (o.status === 'shipped') note(o.buyer_id, 'order', o.id, (o.pickup ? 'Ready for pickup: ' : 'On its way: ') + what, body + (o.tracking_number ? ' · Tracking ' + o.tracking_number : ''), 'account/purchases');
      else if (o.status === 'received') note(o.seller_id, 'order', o.id, 'Delivered: ' + what, body, 'orders');
      else if (o.status === 'cancelled') { const to = actor === o.seller_id ? o.buyer_id : o.seller_id; note(to, 'order', o.id, 'Cancelled: ' + what, body, to === o.buyer_id ? 'account/purchases' : 'orders') }
    }
    // problems with an order (the same rules as public._parcel, _refund_parcel and _problem_note in schema.sql)
    const ACTIVE = ['open', 'declined', 'escalated'];
    const parcel = id => { const o = db.orders.find(x => x.id === id); if (!o) return [];
      return db.orders.filter(x => (x.id === o.id || (o.ship_group && x.ship_group === o.ship_group && x.buyer_id === o.buyer_id && x.seller_id === o.seller_id)) && ['shipped', 'received'].includes(x.status)).sort((a, b) => a.id - b.id) };
    function refundParcel(id, amount) {
      let left = amount;
      for (const o of parcel(id)) { if (left <= 0) break; const part = +Math.min(left, o.total + (o.shipping || 0) - (o.refunded || 0)).toFixed(2); if (part <= 0) continue; left = +(left - part).toFixed(2); o.refunded = +((o.refunded || 0) + part).toFixed(2) }
    }
    function probNote(p, to, title) {
      const ps = parcel(p.order_id), q = ps.reduce((a, x) => a + x.quantity, 0);
      note(to, 'order', p.order_id, title + ': ' + (ps.length === 1 ? q + '× ' + ps[0].card_name : q + ' cards'), `Order #${p.order_id} · Refund ${eur(p.refund ?? p.want)}`, to === p.buyer_id ? 'account/purchases' : 'orders');
    }
    const save = () => { try { localStorage.setItem(DB, JSON.stringify(db)) } catch (e) { fail('This browser is out of storage') } };
    let me = null, cb = () => { };
    const now = () => new Date().toISOString();
    const uid = () => me ? me.id : fail('Sign in first');
    const wait = () => new Promise(r => setTimeout(r, 120));
    const hash = async (salt, pw) => {
      const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pw));
      return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
    };
    const proOf = id => { const a = (db.addresses || {})[id]; return !!(a && a.company && a.vat_id) };
    const prof = id => { const u = db.users.find(x => x.id === id); return u ? { username: u.username, country: u.country || null, pro: proOf(id), pickup: !!u.pickup && proOf(id), pickup_info: u.pickup_info || null } : null };
    const pub = u => ({ id: u.id, username: u.username, country: u.country || null, bio: u.bio || null, created_at: u.created_at, country_code: u.country_code || null, shipping: u.shipping || null, away: !!u.away, away_until: u.away_until || null, pro: proOf(u.id), pickup: !!u.pickup && proOf(u.id), pickup_info: u.pickup_info || null });
    const away = id => isAway(db.users.find(x => x.id === id));
    const vis = l => l.status === 'active' && !away(l.seller_id);
    const set = u => { const was = me && me.id; me = u ? { id: u.id, email: u.email } : null; try { u ? localStorage.setItem(SES, u.id) : localStorage.removeItem(SES); if (!u || localStorage.getItem(AAL) !== u.id) localStorage.removeItem(AAL) } catch (e) { } return was };
    const fresh = () => { db = read() || db };
    const api = {
      mode: 'demo', LANGS, providers: cfg.providers || [], apiBase: API_BASE,
      // Local-only preview; never pretends to notify shared marketplace sellers.
      async traidRequest(p) {
        const owner=uid(); fresh();
        const entries=Object.entries(p.items||{});
        if(entries.length!==1||entries.some(([name,n])=>!name||name.length>200||!Number.isInteger(n)||n<1||n>999)||
           !Number.isInteger(p.price)||p.price<2||p.price>10000000||
           typeof p.preferences!=='string'||p.preferences.length>500) fail('Invalid buy request');
        db.traidRequests=db.traidRequests||[];
        if(db.traidRequests.filter(r=>r.owner===owner&&Date.parse(r.created)>Date.now()-864e5).length>=5)fail('Daily request limit reached');
        const record={id:db.seq++,owner,items:p.items,price:p.price,preferences:p.preferences,created:now(),closed:false};
        db.traidRequests.push(record);save();return {id:record.id};
      },
      async traidDemoRequests() {
        const owner=uid();fresh();return (db.traidRequests||[]).filter(r=>r.owner===owner&&!r.closed&&Date.parse(r.created)>Date.now()-14*864e5);
      },
      async closeTraIDemoRequest(id) {
        const owner=uid();fresh();const r=(db.traidRequests||[]).find(r=>r.id===id&&r.owner===owner);
        if(!r)fail('Request not found');r.closed=true;save();
      },
      async init(onChange) {
        cb = onChange; let id = null; try { id = localStorage.getItem(SES) } catch (e) { }
        const u = db.users.find(x => x.id === id); set(u || null); return me;
      },
      user: () => me,
      async usernameFree(n) { fresh(); return !db.users.some(u => u.username.toLowerCase() === n.toLowerCase()) },
      async signUp(f) {
        checkSignup(f); await wait(); fresh();
        if (db.users.some(u => u.email.toLowerCase() === f.email.toLowerCase())) fail('An account with this email already exists');
        if (!(await api.usernameFree(f.username))) fail('That username is taken');
        const salt = crypto.randomUUID();
        const u = { id: crypto.randomUUID(), email: f.email.trim(), username: f.username, salt, pw: await hash(salt, f.password), created_at: now() };
        db.users.push(u); save(); set(u); cb('SIGNED_IN', me, true); return { needsConfirm: false };
      },
      async signIn({ email, password }) {
        await wait(); fresh();
        const u = db.users.find(x => x.email.toLowerCase() === (email || '').trim().toLowerCase());
        if (!u || u.pw !== await hash(u.salt, password || '')) fail('Wrong email or password');
        const was = set(u); cb('SIGNED_IN', me, was !== u.id);
      },
      async signOut() { set(null); cb('SIGNED_OUT', null, true) },
      async signInWith(provider) { fail(`Sign-in with ${provider === 'google' ? 'Google' : 'Facebook'} works once the site is connected to its database. In demo mode, use email instead`) },
      async resetPassword() { fail('Password reset by email works once the site is connected to its server. In demo mode, create a new account instead') },
      async setPassword(pw) { if ((pw || '').length < 8) fail('Password: at least 8 characters'); const u = db.users.find(x => x.id === uid()); u.salt = crypto.randomUUID(); u.pw = await hash(u.salt, pw); save() },
      async profile() { fresh(); return pub(db.users.find(x => x.id === uid())) },
      async saveProfile(p) {
        fresh(); const u = db.users.find(x => x.id === uid());
        if (p.username !== undefined) {
          if (!USER_RE.test(p.username)) fail('Username: 3 to 20 letters, numbers or _');
          if (db.users.some(x => x !== u && x.username.toLowerCase() === p.username.toLowerCase())) fail('That username is taken');
        }
        checkCountry(p.country_code); checkAway(p);
        const row = pick(p, PROFILE_FIELDS); if ('shipping' in row) row.shipping = cleanShipping(row.shipping); checkPickup(row);
        if (row.pickup && !proOf(u.id)) fail('Store pickup is for professional sellers: add your business name and VAT number to your invoice details first');
        if ((row.pickup ?? u.pickup) && !(row.pickup_info !== undefined ? row.pickup_info : u.pickup_info)) fail('Write your store address and opening hours');
        Object.assign(u, row); save(); return pub(u);
      },
      async cardListings(game, key) {
        fresh(); return db.listings.filter(l => l.game === game && l.card_key === key && vis(l) && l.quantity > 0)
          .sort((a, b) => a.price - b.price).slice(0, 50).map(l => ({ ...l, seller: prof(l.seller_id) }));
      },
      async stores() { fresh(); return db.users.filter(u => u.pickup && proOf(u.id)).map(u => ({ id: u.id, username: u.username, country: u.country || null, country_code: u.country_code || null, pickup_info: u.pickup_info || null, created_at: u.created_at })).sort((a, b) => a.username.localeCompare(b.username)) },
      async events(seller) { fresh(); const from = Date.now() - 3 * 36e5; return (db.events || []).filter(e => Date.parse(e.starts_at) >= from && (!seller || e.seller_id === seller)).sort((a, b) => a.starts_at.localeCompare(b.starts_at)).map(e => { const u = db.users.find(x => x.id === e.seller_id) || {}; return { ...e, seller: { username: u.username, country: u.country || null, country_code: u.country_code || null, pickup_info: u.pickup_info || null } } }) },
      async addEvent(e) {
        const row = cleanEvent(e); fresh(); const me_ = uid(); if (!proOf(me_)) fail('Events are for professional sellers: add your business name and VAT number to your invoice details first');
        db.events = db.events || []; if (db.events.filter(x => x.seller_id === me_ && Date.parse(x.starts_at) > Date.now()).length >= 30) fail('Up to 30 upcoming events per shop');
        const ev = { id: db.seq++, seller_id: me_, created_at: now(), ...row }; db.events.push(ev); save(); return ev;
      },
      async removeEvent(id) { fresh(); db.events = (db.events || []).filter(e => !(e.id === id && e.seller_id === uid())); save() },
      async buyPrefs() { fresh(); const me_ = me && me.id; return me_ ? ((db.buyPrefs || {})[me_] || null) : null },
      async saveBuyPrefs(p) { const prefs = cleanPrefs(p); fresh(); db.buyPrefs = db.buyPrefs || {}; db.buyPrefs[uid()] = prefs; save(); return prefs },
      async lots(game) { fresh(); return db.listings.filter(l => l.lot && l.game === game && vis(l) && l.quantity > 0).sort((a, b) => b.id - a.id).slice(0, 200).map(l => ({ ...l, seller: prof(l.seller_id) })) },
      async lotsWith(game, name) { fresh(); return db.listings.filter(l => l.lot && l.game === game && vis(l) && l.quantity > 0 && (l.lot_items || []).includes(name)).sort((a, b) => a.price - b.price).slice(0, 10) },
      async listing(id) { fresh(); const l = db.listings.find(x => (String(id).startsWith('lot:') ? x.card_key === id : x.id === +id) && (vis(x) || (me && x.seller_id === me.id))); return l ? { ...l, seller: prof(l.seller_id) } : null },
      async addLot(r) {
        const row = cleanLot(r); checkPhotos(row.photos); fresh();
        const l = { id: db.seq++, seller_id: uid(), status: 'active', created_at: now(), updated_at: now(), foil: false, first_ed: false, signed: false, altered: false, ...row };
        db.listings.push(l); searchAlerts(l, null); followAlerts([l]); save(); return l;
      },
      async offerSummary(game, keys) {
        fresh(); const want = new Set(keys.slice(0, 300)), out = {};
        for (const l of db.listings) {
          if (l.game !== game || !vis(l) || !(l.quantity > 0) || !want.has(l.card_key)) continue;
          const r = out[l.card_key] || (out[l.card_key] = { min: l.price, offers: 0, copies: 0, ao: 0 });
          r.min = Math.min(r.min, l.price); r.offers++; r.copies += l.quantity; if (l.accepts_offers !== false) r.ao++;
        }
        return out;
      },
      /* owner dashboard, the same numbers as admin_stats in schema.sql. In demo mode the data is the visitor's own, so any signed-in visitor may see it */
      async isAdmin() { return !!uid() },
      async contactSupport(orderId, topic, body) {
        await wait(); fresh(); const me_ = uid(); body = checkSupport(topic, body);
        if (orderId && !db.orders.some(o => o.id === +orderId && (o.buyer_id === me_ || o.seller_id === me_))) fail('Order not found');
        db.support = db.support || []; const day = new Date(Date.now() - 864e5).toISOString();
        if (db.support.filter(r => r.user_id === me_ && r.created_at > day).length >= 10) fail('You have sent 10 requests today. We will answer those first');
        const r = { id: db.seq++, user_id: me_, order_id: orderId ? +orderId : null, topic, body, status: 'open', created_at: now(), closed_at: null };
        db.support.push(r); save(); return r;
      },
      async adminSupport(status) {
        fresh(); uid();
        return (db.support || []).filter(r => !status || r.status === status).sort((a, b) => b.id - a.id).map(r => {
          const u = db.users.find(x => x.id === r.user_id) || {}, o = r.order_id ? db.orders.find(x => x.id === r.order_id) : null, other = o ? (o.buyer_id === r.user_id ? o.seller_id : o.buyer_id) : null;
          return { ...r, username: u.username, email: u.email, order_role: o ? (o.buyer_id === r.user_id ? 'buyer' : 'seller') : null, card_name: o && o.card_name, order_total: o && o.total, order_status: o && o.status, other_username: other ? (prof(other) || {}).username : null };
        });
      },
      async adminSetSupport(id, status) { fresh(); const r = (db.support || []).find(x => x.id === +id) || fail('Request not found'); r.status = status; r.closed_at = status === 'closed' ? now() : null; save() },
      async salesHistory() {
        fresh(); const me_ = uid(), since = yearAgo();
        return db.orders.filter(o => o.seller_id === me_ && o.created_at >= since).sort((a, b) => a.id - b.id).map(o => ({ ...o, buyer: { country: (db.users.find(u => u.id === o.buyer_id) || {}).country || null } }));
      },
      async adminStats(days) {
        fresh(); if (!uid()) fail('Sign in first');
        const n = Math.min(Math.max(+days || 30, 1), 365), d0 = new Date(); d0.setHours(0, 0, 0, 0); d0.setDate(d0.getDate() - (n - 1));
        const since = d0.toISOString(), inP = x => x.created_at >= since, dayOf = ts => { const t = new Date(ts); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}` };
        const s = db.orders.filter(o => inP(o) && o.status !== 'cancelled'), al = db.listings.filter(l => l.status === 'active' && l.quantity > 0);
        const sum = (xs, f) => +xs.reduce((a, x) => a + f(x), 0).toFixed(2), uniq = xs => new Set(xs).size;
        const daily = []; for (let i = 0; i < n; i++) { const t = new Date(d0); t.setDate(t.getDate() + i); const k = dayOf(t), on = x => dayOf(x.created_at) === k, ss = s.filter(on);
          daily.push({ day: k, signups: db.users.filter(on).length, listings: db.listings.filter(on).length, sales: ss.length, revenue: sum(ss, o => o.total) }) }
        const top = (xs, key, f) => { const m = new Map(); xs.forEach(x => { const k = key(x); m.set(k, [...(m.get(k) || []), x]) }); return [...m.entries()].map(([k, v]) => f(k, v)) };
        const countries = top(db.users, u => u.country_code || '—', (c, v) => ({ country: c, users: v.length })).sort((a, b) => b.users - a.users || a.country.localeCompare(b.country)).slice(0, 12);
        return {
          days: n, since: dayOf(d0), generated: now(),
          totals: { users: db.users.length, new_users: db.users.filter(inP).length, sellers: uniq(al.map(l => l.seller_id)), listings: al.length, copies: sum(al, l => l.quantity),
            stock_value: sum(al, l => l.price * l.quantity), new_listings: db.listings.filter(inP).length, sales: s.length, cards_sold: sum(s, o => o.quantity), revenue: sum(s, o => o.total),
            buyers: uniq(s.map(o => o.buyer_id)), cancelled: db.orders.filter(o => inP(o) && o.status === 'cancelled').length, wishlist: db.wishlist.length,
            sales_all_time: db.orders.filter(o => o.status !== 'cancelled').length, revenue_all_time: sum(db.orders.filter(o => o.status !== 'cancelled'), o => o.total) },
          daily,
          games: ['magic', 'onepiece', 'pokemon', 'yugioh', 'dbsfw', 'dbsm'].map(g => ({ game: g, listings: al.filter(l => l.game === g).length, copies: sum(al.filter(l => l.game === g), l => l.quantity),
            sales: s.filter(o => o.game === g).length, revenue: sum(s.filter(o => o.game === g), o => o.total) })),
          top_sellers: top(s, o => o.seller_id, (id, v) => ({ username: (db.users.find(u => u.id === id) || {}).username || '—', country: (db.users.find(u => u.id === id) || {}).country_code || null, sales: v.length, revenue: sum(v, o => o.total) }))
            .sort((a, b) => b.revenue - a.revenue || a.username.localeCompare(b.username)).slice(0, 10),
          top_cards: top(s, o => o.game + '\u0000' + o.card_key, (k, v) => ({ game: v[0].game, card_key: v[0].card_key, card_name: v[0].card_name, set_code: v[0].set_code || null, cards: sum(v, o => o.quantity), revenue: sum(v, o => o.total) }))
            .sort((a, b) => b.cards - a.cards || a.card_name.localeCompare(b.card_name)).slice(0, 10),
          countries,
        };
      },
      /* the same ranking as popular_cards in schema.sql */
      async popular(game) {
        fresh(); const since = new Date(Date.now() - 30 * 864e5).toISOString(), m = new Map();
        const add = (key, name, field, who) => { let r = m.get(key); if (!r) m.set(key, r = { card_key: key, card_name: name, buyers: new Set(), wishers: new Set(), sellers: new Set() }); r[field].add(who) };
        db.orders.filter(o => o.game === game && o.created_at >= since && ['placed', 'shipped', 'received'].includes(o.status)).forEach(o => add(o.card_key, o.card_name, 'buyers', o.buyer_id));
        db.wishlist.filter(w => w.game === game && w.created_at >= since).forEach(w => add(w.card_key, w.card_name, 'wishers', w.user_id));
        db.listings.filter(l => l.game === game && vis(l) && l.quantity > 0 && l.created_at >= since).forEach(l => add(l.card_key, l.card_name, 'sellers', l.seller_id));
        return [...m.values()].map(r => ({ card_key: r.card_key, card_name: r.card_name, buyers: r.buyers.size, wishers: r.wishers.size, sellers: r.sellers.size, score: 3 * r.buyers.size + 2 * r.wishers.size + r.sellers.size }))
          .sort((a, b) => b.score - a.score || a.card_name.localeCompare(b.card_name) || a.card_key.localeCompare(b.card_key)).slice(0, 48);
      },
      async recentListings(game, limit) {
        fresh(); return db.listings.filter(l => l.game === game && vis(l) && l.quantity > 0)
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id).slice(0, Math.min(+limit || 200, 500)).map(l => ({ ...l, seller: prof(l.seller_id) }));
      },
      async myListings() { fresh(); return db.listings.filter(l => l.seller_id === uid() && l.status !== 'removed').sort((a, b) => b.id - a.id) },
      async addListing(r) {
        const row = { ...pick(r, [...LISTING_FIELDS, 'photos']) }; checkListing(row); checkPhotos(row.photos); const nt = cleanLNote(r.note); if (nt) row.note = nt; fresh();
        flagsOnly({ ...row }); const l = { id: db.seq++, seller_id: uid(), status: 'active', created_at: now(), updated_at: now(), language: 'EN', foil: false, first_ed: false, signed: false, altered: false, photos: [], accepts_offers: true, ...row };
        db.listings.push(l); wishAlerts(l, null); searchAlerts(l, null); followAlerts([l]); save(); return l;
      },
      async addListings(rows) {
        const me_ = uid(), all = rows.map(r => { const row = pick(r, LISTING_FIELDS); flagsOnly({ ...row }); checkListing(row); return row }); fresh();
        const made = all.map(row => { const l = { id: db.seq++, seller_id: me_, status: 'active', created_at: now(), updated_at: now(), language: 'EN', foil: false, first_ed: false, signed: false, altered: false, photos: [], accepts_offers: true, ...row }; db.listings.push(l); wishAlerts(l, null); searchAlerts(l, null); return l });
        followAlerts(made); save(); return all.length;
      },
      async updateListing(id, p) {
        const row = pick(p, ['price', 'quantity', 'photos', 'accepts_offers', 'note']); if ('note' in row) row.note = cleanLNote(row.note); checkListing({ price: 1, quantity: 1, ...row }); checkPhotos(row.photos); fresh();
        const l = db.listings.find(x => x.id === id && x.seller_id === uid()) || fail('Listing not found');
        const old = { ...l }; Object.assign(l, row, { updated_at: now() }); wishAlerts(l, old); searchAlerts(l, old); save(); return l;
      },
      async removeListing(id) { fresh(); const l = db.listings.find(x => x.id === id && x.seller_id === uid()); if (l) { l.status = 'removed'; save() } },
      /* photos live inside this browser's storage, as data addresses */
      photoUrl(p) { return p },
      async photosReady() { return true },
      async uploadPhoto(img) {
        uid(); return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(new Error('Could not read the photo')); r.readAsDataURL(img.demo || img.full) });
      },
      async deletePhotos() { },
      emails: true,
      async mailPrefs() { fresh(); return { email_alerts: true, email_orders: true, email_digest: true, lang: null, ...((db.prefs || {})[uid()] || {}) } },
      async saveMailPrefs(p) { fresh(); const me_ = uid(); db.prefs = db.prefs || {}; db.prefs[me_] = { ...(db.prefs[me_] || {}), ...pick(p, ['email_alerts', 'email_orders', 'email_digest', 'lang']) }; save() },
      // the same as public._digest in schema.sql
      async digestPreview() {
        fresh(); const me_ = uid(), wk = new Date(Date.now() - 7 * 864e5).toISOString(), hits = new Map();
        for (const w of db.wishlist.filter(w => w.user_id === me_))
          for (const l of db.listings.filter(l => l.game === w.game && l.card_key === w.card_key && l.seller_id !== me_ && vis(l) && l.quantity > 0 && l.created_at > wk && (w.max_price == null || l.price <= w.max_price))) {
            const k = w.game + '|' + w.card_key, h = hits.get(k) || { game: w.game, card_key: w.card_key, card_name: w.card_name, set_name: l.set_name, price: l.price, n: 0 };
            h.n++; h.price = Math.min(h.price, l.price); hits.set(k, h);
          }
        const wish = [...hits.values()].sort((a, b) => b.price - a.price), shops = [];
        for (const f of (db.follows || []).filter(f => f.user_id === me_)) {
          const n = db.listings.filter(l => l.seller_id === f.seller_id && l.status === 'active' && l.created_at > wk).length, u = db.users.find(x => x.id === f.seller_id);
          if (n && u && !away(u.id)) shops.push({ username: u.username, n });
        }
        shops.sort((a, b) => b.n - a.n);
        const mine = db.orders.filter(o => o.seller_id === me_), wkO = mine.filter(o => o.created_at > wk && ['placed', 'shipped', 'received'].includes(o.status));
        const parcels = os => new Set(os.map(o => o.ship_group || o.id)).size;
        const sales = wkO.length ? { orders: parcels(wkO), cards: wkO.reduce((a, o) => a + o.quantity, 0), amount: +wkO.reduce((a, o) => a + o.total, 0).toFixed(2) } : undefined;
        const to_ship = parcels(mine.filter(o => o.status === 'placed')), offers = (db.bids || []).filter(b => b.seller_id === me_ && b.status === 'pending' && Date.parse(b.expires_at) > Date.now()).length;
        if (!wish.length && !shops.length && !sales && !to_ship && !offers) return null;
        return { wish: wish.slice(0, 6), wish_total: wish.length, shops: shops.slice(0, 5), ...(sales ? { sales } : {}), to_ship, offers };
      },
      async address() { fresh(); return (db.addresses || {})[uid()] || null },
      async saveAddress(a) { const r = cleanAddress(a); fresh(); const me_ = uid(); db.addresses = db.addresses || {}; db.addresses[me_] = { ...r, user_id: me_, updated_at: now() }; if (!proOf(me_)) { const u = db.users.find(x => x.id === me_); if (u) u.pickup = false } save(); return db.addresses[me_] },
      async problems() { fresh(); const me_ = uid(); return (db.problems || []).filter(p => p.buyer_id === me_ || p.seller_id === me_).sort((a, b) => b.id - a.id) },
      async reportProblem(orderId, reason, body, want, photos) {
        await wait(); const [b, w] = checkProblem(reason, body, want, photos); fresh(); const me_ = uid();
        const o = db.orders.find(x => x.id === +orderId && x.buyer_id === me_) || fail('Order not found');
        if (!['shipped', 'received'].includes(o.status)) fail('You can report a problem once the parcel is on its way');
        if (Date.parse(o.shipped_at || o.created_at) < Date.now() - 60 * 864e5) fail('Problems can be reported up to 60 days after the parcel was sent');
        const ps = parcel(o.id), root = ps[0].id, most = +ps.reduce((a, x) => a + x.total + (x.shipping || 0) - (x.refunded || 0), 0).toFixed(2);
        if (w > most) fail(`Ask for a refund between €0.01 and €${most.toFixed(2)}`);
        db.problems = db.problems || [];
        if (db.problems.some(p => p.order_id === root && ACTIVE.includes(p.status))) fail('A problem with this parcel is already open');
        if (db.problems.filter(p => p.buyer_id === me_ && Date.parse(p.created_at) > Date.now() - 864e5).length >= 10) fail('You have reported 10 problems today. Wait for the answers first');
        const p = { id: db.seq++, order_id: root, ship_group: o.ship_group || null, buyer_id: me_, seller_id: o.seller_id, reason, body: b, photos: photos || [], want: w, refund: null, status: 'open', seller_note: null, decision_note: null, decided_by: null, manual: false, answer_by: new Date(Date.now() + 3 * 864e5).toISOString(), created_at: now(), updated_at: now(), closed_at: null };
        db.problems.push(p); probNote(p, p.seller_id, 'Problem reported'); save(); return p;
      },
      async answerProblem(id, accept, note) {
        fresh(); note = checkNote(note); const p = (db.problems || []).find(x => x.id === +id && x.seller_id === uid()) || fail('Problem not found');
        if (!['open', 'declined'].includes(p.status)) fail('This problem is already settled');
        if (accept) { refundParcel(p.order_id, p.want); Object.assign(p, { status: 'refunded', refund: p.want, decided_by: 'seller', seller_note: note || p.seller_note, closed_at: now() }); probNote(p, p.buyer_id, 'Refund agreed') }
        else { if (!note) fail('Tell the buyer why'); Object.assign(p, { status: 'declined', seller_note: note }); probNote(p, p.buyer_id, 'Refund refused') }
        p.updated_at = now(); save(); return p;
      },
      async escalateProblem(id) {
        fresh(); const me_ = uid(), p = (db.problems || []).find(x => x.id === +id && x.buyer_id === me_) || fail('Problem not found');
        if (!(p.status === 'declined' || (p.status === 'open' && Date.parse(p.answer_by) < Date.now()))) fail('The seller has until ' + new Date(p.answer_by).toUTCString().slice(5, 22) + ' UTC to answer');
        p.status = 'escalated'; p.updated_at = now(); probNote(p, p.seller_id, 'Problem sent to Binderhub'); save(); return p;
      },
      async closeProblem(id) {
        fresh(); const p = (db.problems || []).find(x => x.id === +id && x.buyer_id === uid()) || fail('Problem not found');
        if (!ACTIVE.includes(p.status)) fail('This problem is already settled');
        Object.assign(p, { status: 'closed', decided_by: 'buyer', closed_at: now(), updated_at: now() }); probNote(p, p.seller_id, 'Problem closed'); save(); return p;
      },
      async adminProblems(status) {
        fresh(); uid(); const st = status || 'active';
        return (db.problems || []).filter(p => st === 'all' || (st === 'active' ? ACTIVE.includes(p.status) : p.status === st)).sort((a, b) => b.id - a.id).map(p => {
          const u = id => db.users.find(x => x.id === id) || {};
          return { ...p, buyer: { username: u(p.buyer_id).username, email: u(p.buyer_id).email }, seller: { username: u(p.seller_id).username, email: u(p.seller_id).email },
            lines: parcel(p.order_id).map(o => ({ id: o.id, qty: o.quantity, card_name: o.card_name, set_name: o.set_name, condition: o.condition, total: o.total, shipping: o.shipping, refunded: o.refunded || 0, payout: o.payout || 'none', status: o.status, tracking_number: o.tracking_number, tracking_carrier: o.tracking_carrier })),
            messages: (db.msgs || []).filter(m => m.order_id === p.order_id).slice(-50).map(m => ({ from: m.sender_id === p.buyer_id ? 'buyer' : 'seller', body: m.body, created_at: m.created_at })) };
        });
      },
      async adminDecideProblem(id, refund, note) {
        fresh(); uid(); note = checkNote(note); const p = (db.problems || []).find(x => x.id === +id) || fail('Problem not found');
        if (!ACTIVE.includes(p.status)) fail('This problem is already settled');
        const most = +parcel(p.order_id).reduce((a, x) => a + x.total + (x.shipping || 0) - (x.refunded || 0), 0).toFixed(2); refund = +(+refund || 0).toFixed(2);
        if (refund < 0 || refund > most) fail(`The refund can be €0 to €${most.toFixed(2)}`);
        if (refund > 0) refundParcel(p.order_id, refund);
        Object.assign(p, { status: refund > 0 ? 'refunded' : 'closed', refund, decided_by: 'admin', decision_note: note, closed_at: now(), updated_at: now() });
        probNote(p, p.buyer_id, 'Decision'); probNote(p, p.seller_id, 'Decision'); save(); return p;
      },
      // one invoice per parcel, numbered per seller, copied once and never changed (the same as public.issue_invoice)
      async invoice(orderId) {
        fresh(); const me_ = uid(), o = db.orders.find(x => x.id === +orderId && (x.buyer_id === me_ || x.seller_id === me_)) || fail('Order not found');
        const ps = parcel(o.id); if (!ps.length) fail('An invoice is made once the parcel has been sent');
        db.invoices = db.invoices || []; const root = ps[0], have = db.invoices.find(i => i.order_id === root.id); if (have) return have;
        const a = (db.addresses || {})[o.seller_id], su = db.users.find(x => x.id === o.seller_id) || {}, n = db.invoices.filter(i => i.seller_id === o.seller_id).reduce((m, i) => Math.max(m, i.seq), 0) + 1;
        const clean = x => JSON.parse(JSON.stringify(x, (k, v) => v === null ? undefined : v));
        const sub = +ps.reduce((s_, x) => s_ + x.total, 0).toFixed(2), ship = +ps.reduce((s_, x) => s_ + (x.shipping || 0), 0).toFixed(2), refd = +ps.reduce((s_, x) => s_ + (x.refunded || 0), 0).toFixed(2);
        const inv = { id: db.seq++, order_id: root.id, seller_id: o.seller_id, buyer_id: o.buyer_id, seq: n, number: new Date().getFullYear() + '-' + String(n).padStart(5, '0'), issued_at: now(),
          data: clean({ kind: a ? 'invoice' : 'receipt', seller: { username: su.username, company: a && a.company, name: a && a.name, line1: a && a.line1, line2: a && a.line2, postcode: a && a.postcode, city: a && a.city, country: su.country_code, vat_id: a && a.vat_id },
            buyer: { ...(root.ship_address || {}), username: (prof(o.buyer_id) || {}).username }, lines: ps.map(x => ({ id: x.id, qty: x.quantity, name: x.card_name, set_name: x.set_name, number: x.number, condition: x.condition, language: x.language, foil: x.foil, first_ed: !!x.first_ed, signed: !!x.signed, altered: !!x.altered, unit: x.unit_price, total: x.total })),
            subtotal: sub, shipping: ship, ship_method: root.ship_method, total: +(sub + ship).toFixed(2), refunded_before: refd || null, vat_mode: (a && a.vat_mode) || 'none', vat_rate: a && a.vat_rate, note: a && a.inv_note, order_date: root.created_at, shipped_at: root.shipped_at }) };
        db.invoices.push(inv); save(); return inv;
      },
      async wishlist() { fresh(); return db.wishlist.filter(w => w.user_id === uid()).sort((a, b) => b.created_at.localeCompare(a.created_at)) },
      async addWish(r) {
        fresh(); const me_ = uid(), ex = db.wishlist.find(w => w.user_id === me_ && w.game === r.game && w.card_key === r.card_key);
        if (ex) Object.assign(ex, pick(r, [...CARD_FIELDS, 'max_price'])); else db.wishlist.push({ max_price: null, ...pick(r, [...CARD_FIELDS, 'max_price']), user_id: me_, created_at: now() });
        save();
      },
      async updateWish(game, key, p) { fresh(); const w = db.wishlist.find(x => x.user_id === uid() && x.game === game && x.card_key === key); if (w) { Object.assign(w, pick(p, ['max_price'])); save() } },
      async removeWish(game, key) { fresh(); const me_ = uid(); db.wishlist = db.wishlist.filter(w => !(w.user_id === me_ && w.game === game && w.card_key === key)); save() },
      async lowest(items) {
        fresh(); const want = new Set(items.map(w => w.game + '|' + w.card_key)), out = {};
        db.listings.forEach(l => { const k = l.game + '|' + l.card_key; if (want.has(k) && vis(l) && l.quantity > 0 && !(out[k] <= l.price)) out[k] = l.price });
        return out;
      },
      async buy(id, qty) { const r = await api.buyCart([{ listing_id: id, qty }]); return db.orders.find(o => o.id === r.order_ids[0]) },
      // same rules as public._reserve in schema.sql: all or nothing, postage per seller on that seller's first order
      async buyCart(items) {
        await wait(); fresh(); const me_ = uid(), data = await shipFromFile();
        if (!Array.isArray(items) || !items.length || items.length > 100) fail('Send 1 to 100 items');
        const dest = db.users.find(x => x.id === me_).country_code;
        if (!dest) fail('Choose the country you live in (Account → Settings) so sellers can quote postage');
        const ad = (db.addresses || {})[me_];
        if (!ad) fail('Add your postal address (Account → Settings) so sellers can send your cards');
        const shipAddr = Object.fromEntries(Object.entries({ name: ad.name, line1: ad.line1, line2: ad.line2, postcode: ad.postcode, city: ad.city, country: dest }).filter(([, v]) => v != null));
        const take = new Map(), unit = new Map(), trk = new Set(), unok = new Set(), pk = new Set(), sellers = [];
        for (const it of [...items].sort((a, b) => a.listing_id - b.listing_id)) {
          const q = +it.qty, l = db.listings.find(x => x.id === +it.listing_id);
          if (!(Number.isInteger(q) && q >= 1)) fail('Quantity must be 1 or more');
          if (!l || l.status !== 'active') fail('A listing is no longer for sale');
          if (l.seller_id === me_) fail('You cannot buy your own listing');
          if (away(l.seller_id)) fail(`The seller of ${l.card_name} is on holiday`);
          if ((db.blocks || []).some(b => b.blocker_id === l.seller_id && b.blocked_id === me_)) fail(`The seller of ${l.card_name} does not sell to you`);
          let p = l.price;
          if (it.offer_id) {
            const b = (db.bids || []).find(x => x.id === +it.offer_id);
            if (!b || b.buyer_id !== me_ || b.listing_id !== l.id || b.status !== 'accepted' || Date.parse(b.expires_at) < Date.now()) fail(`Your accepted offer for ${l.card_name} has expired or was used`);
            if (q !== b.quantity) fail(`Your offer for ${l.card_name} is for ${b.quantity} cards`);
            p = b.price;
          }
          unit.set(it, p);
          const used = (take.get(l.id) || 0) + q;
          if (l.quantity < used) fail(`Only ${l.quantity} left of ${l.card_name}`);
          take.set(l.id, used);
          if (it.tracked) trk.add(l.seller_id); if (it.untracked_ok) unok.add(l.seller_id);
          if (it.pickup) { const pf = prof(l.seller_id); if (!pf || !pf.pickup) fail(`The seller of ${l.card_name} does not offer pickup`); pk.add(l.seller_id) }
          if (!sellers.includes(l.seller_id)) sellers.push(l.seller_id);
        }
        // the same as public._reserve: a parcel from this seller that is not sent yet takes the new cards too
        const open = sid => { const xs = db.orders.filter(o => o.buyer_id === me_ && o.seller_id === sid && o.ship_to === dest && o.status === 'placed' && o.ship_group && !!o.pickup === pk.has(sid) && Date.parse(o.created_at) > Date.now() - 14 * 864e5)
          .filter(o => !db.orders.some(x => x.ship_group === o.ship_group && !['placed', 'cancelled'].includes(x.status))).sort((a, b) => b.id - a.id); return xs.length ? xs[0].ship_group : null };
        const grp = new Map(), joined = [];
        for (const sid of sellers) { const g = open(sid); if (g) joined.push(sid); grp.set(sid, g || crypto.randomUUID()) }
        const plan = new Map();
        for (const sid of sellers) {
          const old = db.orders.filter(o => o.ship_group === grp.get(sid) && o.status !== 'cancelled');
          let cards = old.reduce((a, o) => a + o.quantity * (o.lot_cards || 1), 0), value = old.reduce((a, o) => a + o.total, 0);
          for (const it of items) { const l = db.listings.find(x => x.id === +it.listing_id); if (l.seller_id === sid) { cards += +it.qty * (l.lot_cards || 1); value += unit.get(it) * it.qty } }
          const u = db.users.find(x => x.id === sid) || {};
          if (pk.has(sid)) { plan.set(sid, { qt: { name: 'Pickup at the store', cost: 0, tracked: false }, cost: 0, old }); continue }
          const qt = window.BHShip.quote(data, { country: u.country_code, shipping: u.shipping }, dest, cards, +value.toFixed(2), trk.has(sid) || old.some(o => o.ship_tracked));
          if (qt.error) fail(`${u.username || 'A seller'}: ${qt.error}`);
          if (qt.warn === 'untracked' && qt.need && !unok.has(sid)) fail(`${u.username}: parcels worth more than €${qt.limit} go tracked, and this seller has no tracked postage to your country. Choose "Send untracked" to take the risk`);
          const paid = old.reduce((a, o) => a + (o.shipping || 0), 0);
          plan.set(sid, { qt, cost: +Math.max(qt.cost - paid, 0).toFixed(2), old });
        }
        const ids = [], first = new Set(); let amount = 0, shipping = 0;
        for (const it of [...items].sort((a, b) => a.listing_id - b.listing_id)) {
          const l = db.listings.find(x => x.id === +it.listing_id), q = +it.qty, p = unit.get(it), pl = plan.get(l.seller_id);
          l.quantity -= q;
          if (it.offer_id) { const b = db.bids.find(x => x.id === +it.offer_id); b.status = 'used'; b.decided_at = b.decided_at || now() }
          const o = { id: db.seq++, buyer_id: me_, seller_id: l.seller_id, listing_id: l.id, ...pick(l, [...CARD_FIELDS, 'condition', 'language', 'foil']), first_ed: !!l.first_ed, signed: !!l.signed, altered: !!l.altered, lot: !!l.lot, lot_cards: l.lot_cards || null, pickup: pk.has(l.seller_id), ship_address: shipAddr, refunded: 0, unit_price: p, quantity: q, total: +(p * q).toFixed(2), offer_id: it.offer_id ? +it.offer_id : null, status: 'placed', shipping: 0, ship_method: null, ship_tracked: false, ship_untracked_ok: false, ship_group: grp.get(l.seller_id), ship_to: dest, created_at: now(), updated_at: now() };
          db.orders.push(o); ids.push(o.id); amount += o.total;
          if (!first.has(l.seller_id)) { first.add(l.seller_id); o.shipping = pl.cost; shipping += pl.cost }
          orderNote(o, me_);
        }
        for (const [sid, pl] of plan) db.orders.filter(o => o.ship_group === grp.get(sid) && o.status !== 'cancelled').forEach(o => { o.ship_method = pl.qt.name; o.ship_tracked = !!pl.qt.tracked; o.ship_untracked_ok = o.ship_untracked_ok || (pl.qt.warn === 'untracked' && pl.qt.need) });
        save(); return { order_ids: ids, shipping: +shipping.toFixed(2), amount: +(amount + shipping).toFixed(2), joined: joined.map(id => (db.users.find(x => x.id === id) || {}).username) };
      },
      async makeOffer(listingId, qty, price) {
        await wait(); fresh(); const me_ = uid(), l = db.listings.find(x => x.id === +listingId), pr = Math.round(+price * 100) / 100; qty = +qty;
        if (!l || l.status !== 'active' || l.quantity < 1) fail('This listing is no longer for sale');
        if (l.accepts_offers === false) fail('This seller does not take offers on this listing');
        if (away(l.seller_id)) fail('This seller is on holiday');
        if (blockedDemo(me_, l.seller_id)) fail('This seller does not take offers from you');
        if (l.seller_id === me_) fail('That is your own listing');
        if (!(Number.isInteger(qty) && qty >= 1 && qty <= l.quantity)) fail(`Choose 1 to ${l.quantity} cards`);
        if (!(pr >= 0.02)) fail('Offer at least €0.02 a card');
        if (pr >= l.price) fail('Offer less than the asking price, or buy it now');
        db.bids = db.bids || [];
        if (db.bids.filter(b => b.buyer_id === me_ && b.status === 'pending' && Date.parse(b.expires_at) > Date.now()).length >= 30) fail('You have 30 open offers. Wait for answers first');
        const old = db.bids.filter(b => b.buyer_id === me_ && b.listing_id === l.id && b.status === 'pending');
        db.notes = (db.notes || []).filter(n => !(n.kind === 'offer' && !n.read_at && old.some(b => b.id === n.ref)));
        old.forEach(b => { b.status = 'withdrawn'; b.decided_at = now() });
        const b = { id: db.seq++, listing_id: l.id, buyer_id: me_, seller_id: l.seller_id, game: l.game, card_key: l.card_key, card_name: l.card_name, quantity: qty, price: pr, asking: l.price, status: 'pending', created_at: now(), decided_at: null, expires_at: new Date(Date.now() + 3 * 864e5).toISOString() };
        db.bids.push(b);
        note(l.seller_id, 'offer', b.id, `Offer: ${qty}× ${l.card_name}`, `${eur(pr)} each · asking ${eur(l.price)} · ${prof(me_).username}`, 'account/offers');
        save(); return b;
      },
      async answerOffer(id, accept) {
        await wait(); fresh(); const me_ = uid(), b = (db.bids || []).find(x => x.id === +id);
        if (!b || b.seller_id !== me_) fail('Offer not found');
        if (b.status !== 'pending') fail('This offer was already answered or withdrawn');
        if (Date.parse(b.expires_at) < Date.now()) fail('This offer has expired');
        if (accept) {
          const l = db.listings.find(x => x.id === b.listing_id);
          if (!l || l.status !== 'active' || l.quantity < b.quantity) fail(`You no longer have ${b.quantity} of this card for sale`);
          Object.assign(b, { status: 'accepted', decided_at: now(), expires_at: new Date(Date.now() + 48 * 36e5).toISOString() });
          note(b.buyer_id, 'offer', b.id, `Offer accepted: ${b.quantity}× ${b.card_name}`, `${eur(b.price)} each · buy within 48 hours`, 'account/offers');
        } else {
          Object.assign(b, { status: 'declined', decided_at: now() });
          note(b.buyer_id, 'offer', b.id, `Offer declined: ${b.quantity}× ${b.card_name}`, `${eur(b.price)} each`, 'account/offers');
        }
        save(); return b;
      },
      async withdrawOffer(id) { fresh(); const me_ = uid(), b = (db.bids || []).find(x => x.id === +id && x.buyer_id === me_ && ['pending', 'accepted'].includes(x.status)); if (b) { b.status = 'withdrawn'; b.decided_at = now(); save() } },
      async myOffers() {
        fresh(); const me_ = uid();
        return (db.bids || []).filter(b => b.buyer_id === me_ || b.seller_id === me_).sort((a, b) => b.id - a.id).slice(0, 200).map(b => {
          const l = db.listings.find(x => x.id === b.listing_id);
          return { ...b, buyer: prof(b.buyer_id), seller: prof(b.seller_id), listing: l && (l.status === 'active' || l.seller_id === me_) ? { ...l } : null };
        });
      },
      async thread(orderId) {
        fresh(); const me_ = uid(), o = db.orders.find(x => x.id === +orderId && (x.buyer_id === me_ || x.seller_id === me_)) || fail('Order not found');
        const os = (o.ship_group ? db.orders.filter(x => x.ship_group === o.ship_group) : [o]).sort((a, b) => a.id - b.id).map(x => ({ ...x, buyer: prof(x.buyer_id), seller: prof(x.seller_id) }));
        const root = os[0].id, msgs = (db.msgs || []).filter(m => m.order_id === root).sort((a, b) => a.id - b.id);
        return { root, orders: os, msgs, role: o.buyer_id === me_ ? 'buyer' : 'seller', other: (prof(o.buyer_id === me_ ? o.seller_id : o.buyer_id) || {}).username };
      },
      async sendMessage(orderId, body) {
        const txt = checkMsg(body); await wait(); fresh(); const me_ = uid(), o = db.orders.find(x => x.id === +orderId && (x.buyer_id === me_ || x.seller_id === me_)) || fail('Order not found');
        if (o.status === 'awaiting_payment') fail('Messages open once the order is paid');
        if (blockedDemo(o.buyer_id, o.seller_id)) fail('One of you has blocked the other. Use Contact support for this order');
        db.msgs = db.msgs || [];
        if (db.msgs.filter(m => m.sender_id === me_ && Date.parse(m.created_at) > Date.now() - 36e5).length >= 60) fail('Too many messages. Wait a while and try again');
        const m = { id: db.seq++, order_id: o.id, sender_id: me_, body: txt, created_at: now(), read_at: null }; db.msgs.push(m);
        const who = me_ === o.buyer_id ? o.seller_id : o.buyer_id;
        if (!(db.notes || []).some(n => n.user_id === who && n.kind === 'message' && n.ref === o.id && !n.read_at)) note(who, 'message', o.id, 'Message from ' + prof(me_).username, txt.slice(0, 140), 'msg/' + o.id);
        save(); return m;
      },
      async readMessages(orderId) {
        fresh(); const me_ = uid(), o = db.orders.find(x => x.id === +orderId && (x.buyer_id === me_ || x.seller_id === me_)); if (!o) return;
        let ch = false; (db.msgs || []).forEach(m => { if (m.order_id === o.id && !m.read_at && m.sender_id !== me_) { m.read_at = now(); ch = true } }); if (ch) save();
      },
      async unreadMessages() {
        if (!me) return {}; fresh(); const me_ = me.id, mine = new Set(db.orders.filter(o => o.buyer_id === me_ || o.seller_id === me_).map(o => o.id)), out = {};
        (db.msgs || []).forEach(m => { if (mine.has(m.order_id) && !m.read_at && m.sender_id !== me_) out[m.order_id] = (out[m.order_id] || 0) + 1 }); return out;
      },
      async shipData() { return shipFromFile() },
      async shipProfiles(ids) {
        fresh(); const out = {};
        new Set(ids).forEach(id => { const u = db.users.find(x => x.id === id); if (u) { const pf = prof(id); out[id] = { country: u.country_code || null, shipping: u.shipping || null, pickup: pf.pickup, pickup_info: pf.pickup_info } } });
        return out;
      },
      async purchases() { fresh(); return db.orders.filter(o => o.buyer_id === uid()).sort((a, b) => b.id - a.id).map(o => ({ ...o, seller: prof(o.seller_id), review: (db.reviews || []).find(r => r.order_id === o.id) || null })) },
      async sales() { fresh(); return db.orders.filter(o => o.seller_id === uid()).sort((a, b) => b.id - a.id).map(o => ({ ...o, buyer: prof(o.buyer_id) })) },
      async setStatus(id, status) {
        fresh(); const me_ = uid(), o = db.orders.find(x => x.id === id && (x.buyer_id === me_ || x.seller_id === me_)) || fail('Order not found');
        const ok = (status === 'shipped' && me_ === o.seller_id && o.status === 'placed') || (status === 'received' && me_ === o.buyer_id && o.status === 'shipped') || (status === 'cancelled' && o.status === 'placed');
        if (!ok) fail(`This order cannot change from ${o.status} to ${status}`);
        if (status === 'cancelled') {
          const l = db.listings.find(x => x.id === o.listing_id); if (l) l.quantity += o.quantity;
          const t = o.shipping > 0 && db.orders.filter(x => x.ship_group && x.ship_group === o.ship_group && x.id !== o.id && ['placed', 'shipped'].includes(x.status)).sort((a, b) => a.id - b.id)[0];
          if (t) { t.shipping = +(t.shipping + o.shipping).toFixed(2); t.ship_method = t.ship_method || o.ship_method; o.shipping = 0 }
        }
        o.status = status; o.updated_at = now(); if (status === 'shipped') o.shipped_at = now(); orderNote(o, me_); save(); return o;
      },
      async setTracking(id, carrier, number) {
        fresh(); const me_ = uid(), [c, n] = cleanTracking(carrier, number), o = db.orders.find(x => x.id === +id && x.seller_id === me_) || fail('Order not found');
        if (!['placed', 'shipped'].includes(o.status)) fail('This order is already closed');
        const was = o.tracking_number, all = db.orders.filter(x => x.seller_id === me_ && ['placed', 'shipped'].includes(x.status) && (x.id === o.id || (o.ship_group && x.ship_group === o.ship_group)));
        all.forEach(x => { x.tracking_carrier = c; x.tracking_number = n });
        if (o.status === 'shipped' && n && n !== was) note(o.buyer_id, 'order', o.id, `Tracking added: ${o.quantity}× ${o.card_name}`, `Order #${o.id} · Tracking ${n}`, 'account/purchases');
        save(); return all.length;
      },
      async rateBuyer(orderId, stars, comment) {
        checkReview(stars, comment); await wait(); fresh(); const me_ = uid(); let o = db.orders.find(x => x.id === +orderId && x.seller_id === me_) || fail('Order not found');
        if (!['shipped', 'received'].includes(o.status)) fail('Rate the buyer once the parcel is on its way');
        if (o.ship_group) o = db.orders.filter(x => x.ship_group === o.ship_group && x.seller_id === me_ && ['shipped', 'received'].includes(x.status)).sort((a, b) => a.id - b.id)[0];
        db.breviews = (db.breviews || []).filter(r => r.order_id !== o.id);
        const r = { order_id: o.id, buyer_id: o.buyer_id, seller_id: me_, stars, comment: (comment || '').trim().slice(0, 500) || null, created_at: now() };
        db.breviews.push(r); save(); return r;
      },
      async buyerReviewsGiven() { fresh(); const me_ = uid(); return (db.breviews || []).filter(r => r.seller_id === me_) },
      async buyerStats(ids) {
        fresh(); const out = {};
        for (const id of new Set(ids)) { const rs = (db.breviews || []).filter(r => r.buyer_id === id);
          out[id] = { rating: rs.length ? Math.round(rs.reduce((a, r) => a + r.stars, 0) / rs.length * 10) / 10 : null, ratings: rs.length,
            parcels: new Set(db.orders.filter(o => o.buyer_id === id && o.status === 'received').map(o => o.ship_group || o.id)).size } }
        return out;
      },
      async buyerReviews(id) { fresh(); return (db.breviews || []).filter(r => r.buyer_id === id).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(r => ({ ...r, seller: prof(r.seller_id) })) },
      async blocks() { if (!me) return []; fresh(); const me_ = uid(); return (db.blocks || []).filter(b => b.blocker_id === me_).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(b => ({ ...b, member: prof(b.blocked_id) })) },
      async block(id) {
        await wait(); fresh(); const me_ = uid(); if (id === me_) fail('That is you'); db.blocks = db.blocks || [];
        if (db.blocks.some(b => b.blocker_id === me_ && b.blocked_id === id)) return;
        if (db.blocks.filter(b => b.blocker_id === me_).length >= 500) fail('You can block up to 500 members');
        db.blocks.push({ blocker_id: me_, blocked_id: id, created_at: now() });
        db.follows = (db.follows || []).filter(f => !(f.user_id === id && f.seller_id === me_));
        (db.bids || []).filter(b => b.status === 'pending' && ((b.seller_id === me_ && b.buyer_id === id) || (b.seller_id === id && b.buyer_id === me_))).forEach(b => { b.status = 'declined'; b.decided_at = now() });
        save();
      },
      async unblock(id) { fresh(); const me_ = uid(); db.blocks = (db.blocks || []).filter(b => !(b.blocker_id === me_ && b.blocked_id === id)); save() },
      async reportListing(id, reason, body) {
        body = checkReport(reason, body); await wait(); fresh(); const me_ = uid(), l = db.listings.find(x => x.id === +id);
        if (!l || l.status !== 'active') fail('This listing is no longer for sale');
        if (l.seller_id === me_) fail('That is your own listing');
        db.reports = db.reports || [];
        if (db.reports.some(r => r.listing_id === l.id && r.reporter_id === me_ && r.status === 'open')) fail('You have already reported this listing');
        if (db.reports.filter(r => r.reporter_id === me_ && Date.parse(r.created_at) > Date.now() - 864e5).length >= 20) fail('You have reported 20 listings today. Thank you: we look at them first');
        const r = { id: db.seq++, listing_id: l.id, reporter_id: me_, seller_id: l.seller_id, reason, body, status: 'open', created_at: now() };
        db.reports.push(r); save(); return r;
      },
      async adminReports(status) {
        fresh(); status = status || 'open'; const by = new Map();
        for (const r of (db.reports || []).filter(r => status === 'all' || r.status === status)) { if (!by.has(r.listing_id)) by.set(r.listing_id, []); by.get(r.listing_id).push(r) }
        return [...by].map(([lid, rs]) => { const l = db.listings.find(x => x.id === lid) || {};
          return { listing_id: lid, game: l.game, card_key: l.card_key, card_name: l.card_name, set_name: l.set_name, condition: l.condition, language: l.language, price: l.price, quantity: l.quantity, photos: l.photos || [], listing_status: l.status,
            seller: (prof(l.seller_id) || {}).username, seller_id: l.seller_id, status: rs.some(r => r.status === 'open') ? 'open' : rs[0].status, last: rs[rs.length - 1].created_at,
            reports: rs.map(r => ({ id: r.id, reason: r.reason, body: r.body, by: (prof(r.reporter_id) || {}).username, at: r.created_at, status: r.status })) } })
          .sort((a, b) => b.last.localeCompare(a.last));
      },
      async adminDecideReport(listingId, remove, note_) {
        await wait(); fresh(); const l = db.listings.find(x => x.id === +listingId) || fail('Listing not found'); let n = 0;
        (db.reports || []).filter(r => r.listing_id === l.id && r.status === 'open').forEach(r => { r.status = remove ? 'removed' : 'dismissed'; r.decided_at = now(); n++ });
        if (remove) { l.status = 'removed'; note(l.seller_id, 'support', l.id, 'Listing removed: ' + l.card_name, (note_ || '').trim() || 'It broke the rules for listings. Contact support if you think this is a mistake', 'account/listings') }
        save(); return n;
      },
      async savedSearches() { if (!me) return []; fresh(); const me_ = uid(); return (db.searches || []).filter(x => x.user_id === me_).sort((a, b) => b.id - a.id) },
      async saveSearch(s_) {
        const c = cleanSearch(s_); await wait(); fresh(); const me_ = uid(); db.searches = db.searches || [];
        if (db.searches.filter(x => x.user_id === me_).length >= 20) fail('You can save up to 20 searches. Delete one first');
        if (db.searches.some(x => x.user_id === me_ && x.game === c.game && x.q.toLowerCase() === c.q.toLowerCase() && x.set_code === c.set_code && x.max_price === c.max_price && x.min_cond === c.min_cond && x.lang === c.lang && x.first_ed === c.first_ed)) fail('You have already saved this search');
        const r = { id: db.seq++, user_id: me_, ...c, created_at: now() }; db.searches.push(r); save(); return r;
      },
      async deleteSearch(id) { fresh(); const me_ = uid(); db.searches = (db.searches || []).filter(x => !(x.id === +id && x.user_id === me_)); save() },
      async mfaStatus() { if (!me) return { on: false, needCode: false }; fresh(); const m = (db.mfa || {})[me.id]; return { on: !!(m && m.on), factorId: m && m.on ? 'demo' : null, needCode: !!(m && m.on) && !aal2() } },
      async mfaEnroll() { fresh(); const me_ = uid(); db.mfa = db.mfa || {}; const secret = b32(32); db.mfa[me_] = { secret, on: false }; save();
        const u = db.users.find(x => x.id === me_); return { id: 'demo', qr: null, secret, uri: `otpauth://totp/Binderhub:${encodeURIComponent(u.email)}?secret=${secret}&issuer=Binderhub` } },
      async mfaVerify(factorId, code) { code = checkCode(code); fresh(); const me_ = uid(), m = (db.mfa || {})[me_] || fail('Two-step sign-in is off');
        if (!(await codeOk(m.secret, code))) fail('That code is wrong or too old. Try the newest one');
        m.on = true; save(); try { localStorage.setItem(AAL, me_) } catch (e) { } },
      async mfaCode(code) { return api.mfaVerify('demo', code) },
      async mfaDisable(code) { await api.mfaVerify('demo', code); delete db.mfa[me.id]; save() },
      async listKeys() { fresh(); const me_ = uid(); return (db.keys || []).filter(k => k.user_id === me_ && !k.revoked_at).sort((a, b) => b.id - a.id) },
      async createKey(name, scopes, thirdParty) {
        fresh(); const me_ = uid(); db.keys = db.keys || [];
        if (db.keys.filter(k => k.user_id === me_ && !k.revoked_at).length >= 20) fail('You can have 20 active keys. Revoke one first');
        const b = new Uint8Array(20); crypto.getRandomValues(b);
        const token = 'bh_live_' + [...b].map(x => x.toString(16).padStart(2, '0')).join('');
        const k = { id: db.seq++, user_id: me_, name: name || 'Untitled key', prefix: token.slice(0, 14), key_hash: await hash('', token), scopes: [...new Set(scopes)], third_party: !!thirdParty, created_at: now(), last_used_at: null, revoked_at: null };
        db.keys.push(k); save(); return { ...k, token };
      },
      async revokeKey(id) { fresh(); const k = (db.keys || []).find(x => x.id === id && x.user_id === uid()); if (k) { k.revoked_at = now(); save() } },
      async listingsByIds(ids) { fresh(); const want = new Set(ids.map(Number)); return db.listings.filter(l => want.has(l.id) && vis(l)).map(l => ({ ...l, seller: prof(l.seller_id) })) },
      async offersForNames(game, names) {
        fresh(); const want = new Set(names);
        return db.listings.filter(l => l.game === game && want.has(l.card_name) && vis(l) && l.quantity > 0)
          .sort((a, b) => a.price - b.price || a.id - b.id).map(l => ({ ...l, seller: prof(l.seller_id) }));
      },
      async offersForKeys(game, keys) {
        fresh(); const want = new Set(keys);
        return db.listings.filter(l => l.game === game && want.has(l.card_key) && vis(l) && l.quantity > 0)
          .sort((a, b) => a.price - b.price || a.id - b.id).map(l => ({ ...l, seller: prof(l.seller_id) }));
      },
      async following() {
        fresh(); const me_ = uid();
        return (db.follows || []).filter(f => f.user_id === me_).sort((a, b) => b.created_at.localeCompare(a.created_at))
          .map(f => { const u = db.users.find(x => x.id === f.seller_id); return { seller_id: f.seller_id, created_at: f.created_at, seller: u ? { username: u.username, country: u.country || null, away: !!u.away, away_until: u.away_until || null } : null } });
      },
      async follow(sellerId) {
        fresh(); const me_ = uid(); if (sellerId === me_) fail('That is your own shop'); if (!db.users.some(x => x.id === sellerId)) fail('Seller not found');
        db.follows = db.follows || []; if (!db.follows.some(f => f.user_id === me_ && f.seller_id === sellerId)) db.follows.push({ user_id: me_, seller_id: sellerId, created_at: now() }); save();
      },
      async unfollow(sellerId) { fresh(); const me_ = uid(); db.follows = (db.follows || []).filter(f => !(f.user_id === me_ && f.seller_id === sellerId)); save() },
      async followerCount(sellerId) { fresh(); return (db.follows || []).filter(f => f.seller_id === sellerId).length },
      async sellerStats(ids) {
        fresh(); const out = {};
        new Set(ids).forEach(id => {
          const rs = (db.reviews || []).filter(r => r.seller_id === id);
          const since = new Date(Date.now() - 180 * 864e5).toISOString(), par = new Map();
          db.orders.filter(o => o.seller_id === id && o.shipped_at && o.created_at > since).forEach(o => { const k = o.ship_group || o.id, d = (Date.parse(o.shipped_at) - Date.parse(o.created_at)) / 864e5; par.set(k, Math.min(par.get(k) ?? d, d)) });
          const ds = [...par.values()].sort((a, b) => a - b), med = ds.length ? (ds.length % 2 ? ds[(ds.length - 1) / 2] : (ds[ds.length / 2 - 1] + ds[ds.length / 2]) / 2) : null;
          out[id] = { rating: rs.length ? Math.round(rs.reduce((a, r) => a + r.stars, 0) / rs.length * 10) / 10 : null, ratings: rs.length, sales: db.orders.filter(o => o.seller_id === id && o.status === 'received').length, shipped: ds.length, ship_days: med == null ? null : Math.round(med * 10) / 10 };
        });
        return out;
      },
      async sellerReviews(id) {
        fresh(); return (db.reviews || []).filter(r => r.seller_id === id).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 50)
          .map(r => ({ stars: r.stars, comment: r.comment, created_at: r.created_at, card_name: (db.orders.find(o => o.id === r.order_id) || {}).card_name, buyer: prof(r.buyer_id) }));
      },
      async sellerProfile(id) { fresh(); const u = db.users.find(x => x.id === id) || fail('Seller not found'); return pub(u) },
      async sellerByName(name) { fresh(); if (!USER_RE.test(name || '')) return null; const u = db.users.find(x => (x.username || '').toLowerCase() === name.toLowerCase()); return u ? pub(u) : null },
      async sellerListings(id) { fresh(); return db.listings.filter(l => l.seller_id === id && l.status === 'active' && (vis(l) || (me && me.id === id)) && l.quantity > 0).sort((a, b) => b.id - a.id).slice(0, 500) },
      async leaveReview(orderId, stars, comment) {
        checkReview(stars, comment); await wait(); fresh(); const me_ = uid();
        const o = db.orders.find(x => x.id === orderId && x.buyer_id === me_) || fail('Order not found');
        if (o.status !== 'received') fail('Rate the seller once the cards have arrived');
        db.reviews = (db.reviews || []).filter(r => r.order_id !== o.id);
        const r = { order_id: o.id, seller_id: o.seller_id, buyer_id: me_, stars, comment: (comment || '').trim() || null, created_at: now() };
        db.reviews.push(r); save(); return r;
      },
      async notifications() { fresh(); const me_ = uid(); return (db.notes || []).filter(n => n.user_id === me_).sort((a, b) => b.id - a.id).slice(0, 30) },
      async markRead() { fresh(); const me_ = uid(); (db.notes || []).forEach(n => { if (n.user_id === me_ && !n.read_at) n.read_at = now() }); save() },
      async clearNotifications() { fresh(); const me_ = uid(); db.notes = (db.notes || []).filter(n => n.user_id !== me_); save() },
      payments: false, feePercent: cfg.feePercent ?? 3,
      async checkout() { fail('Card payments work once the site is connected to its server') },
      async connectPayouts() { fail('Payouts work once the site is connected to its server') },
      async payoutStatus() { return { connected: false, payouts_enabled: false } },
      async runJobs() { },
    };
    return api;
  }

  window.BH = cfg.supabaseUrl && cfg.supabaseAnonKey ? supabaseBackend() : demoBackend();
})();

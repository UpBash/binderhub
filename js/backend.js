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
  const PROFILE_FIELDS = ['username', 'country', 'bio', 'country_code', 'shipping', 'away', 'away_until'];
  const PUBLIC_PROFILE_OLD = 'id,username,country,bio,created_at', PUBLIC_PROFILE = PUBLIC_PROFILE_OLD + ',away,away_until';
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
  const items_ = items => items.map(i => ({ listing_id: +i.listing_id, qty: +i.qty, ...(i.offer_id ? { offer_id: +i.offer_id } : {}) }));
  const checkMsg = t => { t = (t || '').trim(); if (!t) fail('Write a message first'); if (t.length > 1000) fail('Keep a message under 1,000 characters'); return t };
  const LISTING_FIELDS = [...CARD_FIELDS, 'condition', 'language', 'foil', 'price', 'quantity', 'accepts_offers'];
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
      async resetPassword(email) { await load(); await q(sb.auth.resetPasswordForEmail(email, { redirectTo: here() })) },
      async setPassword(password) { if ((password || '').length < 8) fail('Password: at least 8 characters'); await q(sb.auth.updateUser({ password })) },
      async profile() { return q(sb.from('profiles').select('*').eq('id', uid()).single()) },
      async saveProfile(p) {
        if (p.username !== undefined && !USER_RE.test(p.username)) fail('Username: 3 to 20 letters, numbers or _');
        checkCountry(p.country_code); checkAway(p);
        const row = pick(p, PROFILE_FIELDS); if ('shipping' in row) row.shipping = cleanShipping(row.shipping);
        try { return await q(sb.from('profiles').update(row).eq('id', uid()).select().single()) }
        catch (e) { if (/duplicate|unique/i.test(e.message)) fail('That username is taken'); throw e }
      },
      async cardListings(game, key) {
        return q(sb.from('listings').select('*, seller:profiles(username,country)').eq('game', game).eq('card_key', key)
          .eq('status', 'active').gt('quantity', 0).order('price').limit(50));
      },
      /* browse categories */
      /* owner dashboard: only accounts in the admins table (the database refuses everyone else) */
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
        const row = { ...pick(r, LISTING_FIELDS), seller_id: uid() };
        if (r.photos && r.photos.length) row.photos = r.photos;
        checkListing(row); checkPhotos(row.photos); return q(sb.from('listings').insert(row).select().single());
      },
      // many listings in one go (bulk listing): checked first, then sent 100 at a time
      async addListings(rows) {
        const me_ = uid(), all = rows.map(r => { const row = { ...pick(r, LISTING_FIELDS), seller_id: me_ }; checkListing(row); return row });
        let n = 0; for (let i = 0; i < all.length; i += 100) { await q(sb.from('listings').insert(all.slice(i, i + 100))); n += Math.min(100, all.length - i) }
        return n;
      },
      async updateListing(id, p) { const row = pick(p, ['price', 'quantity', 'photos', 'accepts_offers']); checkListing({ price: 1, quantity: 1, ...row }); checkPhotos(row.photos); return q(sb.from('listings').update(row).eq('id', id).select().single()) },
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
        try { return (await q(sb.from('notify_prefs').select('email_alerts,email_orders,lang').eq('user_id', uid()).maybeSingle())) || { email_alerts: true, email_orders: true, lang: null } }
        catch (e) { return null }
      },
      async saveMailPrefs(p) { await q(sb.from('notify_prefs').upsert({ ...pick(p, ['email_alerts', 'email_orders', 'lang']), user_id: uid() })) },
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
          (await q(sb.from('profiles').select('id,country_code,shipping').in('id', ids.slice(i, i + 100))))
            .forEach(p => out[p.id] = { country: p.country_code, shipping: p.shipping });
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
      async sellerProfile(id) { return q(sb.from('profiles').select(PUBLIC_PROFILE).eq('id', id).single()).catch(e => { if (!/away/.test(e.message)) throw e; return q(sb.from('profiles').select(PUBLIC_PROFILE_OLD).eq('id', id).single()) }) },
      async sellerByName(name) {
        if (!USER_RE.test(name || '')) return null; const get = f => q(sb.from('profiles').select(f).ilike('username', name.replace(/_/g, '\\_')).maybeSingle());
        // a database without holiday mode yet (binderhub_setup.sql not run again) has no away columns
        return get(PUBLIC_PROFILE).catch(e => { if (!/away/.test(e.message)) throw e; return get(PUBLIC_PROFILE_OLD) });
      },
      async sellerListings(id) { return q(sb.from('listings').select('*').eq('seller_id', id).eq('status', 'active').gt('quantity', 0).order('created_at', { ascending: false }).limit(500)) },
      async leaveReview(orderId, stars, comment) { checkReview(stars, comment); return q(sb.rpc('leave_review', { p_order: orderId, p_stars: stars, p_comment: comment || '' })) },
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
    function orderNote(o, actor) {
      const what = o.quantity + '× ' + o.card_name, body = `Order #${o.id} · ${eur(o.total)}`;
      if (o.status === 'placed') note(o.seller_id, 'order', o.id, 'New order: ' + what, body, 'orders');
      else if (o.status === 'shipped') note(o.buyer_id, 'order', o.id, 'On its way: ' + what, body + (o.tracking_number ? ' · Tracking ' + o.tracking_number : ''), 'account/purchases');
      else if (o.status === 'received') note(o.seller_id, 'order', o.id, 'Delivered: ' + what, body, 'orders');
      else if (o.status === 'cancelled') { const to = actor === o.seller_id ? o.buyer_id : o.seller_id; note(to, 'order', o.id, 'Cancelled: ' + what, body, to === o.buyer_id ? 'account/purchases' : 'orders') }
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
    const prof = id => { const u = db.users.find(x => x.id === id); return u ? { username: u.username, country: u.country || null } : null };
    const pub = u => ({ id: u.id, username: u.username, country: u.country || null, bio: u.bio || null, created_at: u.created_at, country_code: u.country_code || null, shipping: u.shipping || null, away: !!u.away, away_until: u.away_until || null });
    const away = id => isAway(db.users.find(x => x.id === id));
    const vis = l => l.status === 'active' && !away(l.seller_id);
    const set = u => { const was = me && me.id; me = u ? { id: u.id, email: u.email } : null; try { u ? localStorage.setItem(SES, u.id) : localStorage.removeItem(SES) } catch (e) { } return was };
    const fresh = () => { db = read() || db };
    const api = {
      mode: 'demo', LANGS, providers: cfg.providers || [], apiBase: API_BASE,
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
        const row = pick(p, PROFILE_FIELDS); if ('shipping' in row) row.shipping = cleanShipping(row.shipping);
        Object.assign(u, row); save(); return pub(u);
      },
      async cardListings(game, key) {
        fresh(); return db.listings.filter(l => l.game === game && l.card_key === key && vis(l) && l.quantity > 0)
          .sort((a, b) => a.price - b.price).slice(0, 50).map(l => ({ ...l, seller: prof(l.seller_id) }));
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
          games: ['magic', 'onepiece', 'pokemon', 'yugioh'].map(g => ({ game: g, listings: al.filter(l => l.game === g).length, copies: sum(al.filter(l => l.game === g), l => l.quantity),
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
        const row = { ...pick(r, [...LISTING_FIELDS, 'photos']) }; checkListing(row); checkPhotos(row.photos); fresh();
        const l = { id: db.seq++, seller_id: uid(), status: 'active', created_at: now(), updated_at: now(), language: 'EN', foil: false, photos: [], accepts_offers: true, ...row };
        db.listings.push(l); wishAlerts(l, null); followAlerts([l]); save(); return l;
      },
      async addListings(rows) {
        const me_ = uid(), all = rows.map(r => { const row = pick(r, LISTING_FIELDS); checkListing(row); return row }); fresh();
        const made = all.map(row => { const l = { id: db.seq++, seller_id: me_, status: 'active', created_at: now(), updated_at: now(), language: 'EN', foil: false, photos: [], accepts_offers: true, ...row }; db.listings.push(l); wishAlerts(l, null); return l });
        followAlerts(made); save(); return all.length;
      },
      async updateListing(id, p) {
        const row = pick(p, ['price', 'quantity', 'photos', 'accepts_offers']); checkListing({ price: 1, quantity: 1, ...row }); checkPhotos(row.photos); fresh();
        const l = db.listings.find(x => x.id === id && x.seller_id === uid()) || fail('Listing not found');
        const old = { ...l }; Object.assign(l, row, { updated_at: now() }); wishAlerts(l, old); save(); return l;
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
      async mailPrefs() { fresh(); return { email_alerts: true, email_orders: true, lang: null, ...((db.prefs || {})[uid()] || {}) } },
      async saveMailPrefs(p) { fresh(); const me_ = uid(); db.prefs = db.prefs || {}; db.prefs[me_] = { ...(db.prefs[me_] || {}), ...pick(p, ['email_alerts', 'email_orders', 'lang']) }; save() },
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
        const take = new Map(), groups = new Map();
        const unit = new Map();
        for (const it of [...items].sort((a, b) => a.listing_id - b.listing_id)) {
          const q = +it.qty, l = db.listings.find(x => x.id === +it.listing_id);
          if (!(Number.isInteger(q) && q >= 1)) fail('Quantity must be 1 or more');
          if (!l || l.status !== 'active') fail('A listing is no longer for sale');
          if (l.seller_id === me_) fail('You cannot buy your own listing');
          if (away(l.seller_id)) fail(`The seller of ${l.card_name} is on holiday`);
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
          if (!groups.has(l.seller_id)) groups.set(l.seller_id, { cards: 0, value: 0 });
          const g = groups.get(l.seller_id); g.cards += q; g.value += p * q;
        }
        const quotes = new Map();
        for (const [sid, g] of groups) {
          const u = db.users.find(x => x.id === sid) || {};
          const qt = window.BHShip.quote(data, { country: u.country_code, shipping: u.shipping }, dest, g.cards, +g.value.toFixed(2));
          if (qt.error) fail(`${u.username || 'A seller'}: ${qt.error}`);
          quotes.set(sid, qt);
        }
        const ids = [], first = new Map(); let amount = 0, shipping = 0;
        for (const it of [...items].sort((a, b) => a.listing_id - b.listing_id)) {
          const l = db.listings.find(x => x.id === +it.listing_id), q = +it.qty, p = unit.get(it);
          l.quantity -= q;
          if (it.offer_id) { const b = db.bids.find(x => x.id === +it.offer_id); b.status = 'used'; b.decided_at = b.decided_at || now() }
          if (!first.has(l.seller_id)) first.set(l.seller_id, crypto.randomUUID());
          const o = { id: db.seq++, buyer_id: me_, seller_id: l.seller_id, listing_id: l.id, ...pick(l, [...CARD_FIELDS, 'condition', 'language', 'foil']), unit_price: p, quantity: q, total: +(p * q).toFixed(2), offer_id: it.offer_id ? +it.offer_id : null, status: 'placed', shipping: 0, ship_method: null, ship_group: first.get(l.seller_id), ship_to: dest, created_at: now(), updated_at: now() };
          db.orders.push(o); ids.push(o.id); amount += o.total;
          const qt = quotes.get(l.seller_id);
          if (qt) { o.shipping = qt.cost; o.ship_method = qt.name; shipping += qt.cost; quotes.delete(l.seller_id) }
          orderNote(o, me_);
        }
        save(); return { order_ids: ids, shipping: +shipping.toFixed(2), amount: +(amount + shipping).toFixed(2) };
      },
      async makeOffer(listingId, qty, price) {
        await wait(); fresh(); const me_ = uid(), l = db.listings.find(x => x.id === +listingId), pr = Math.round(+price * 100) / 100; qty = +qty;
        if (!l || l.status !== 'active' || l.quantity < 1) fail('This listing is no longer for sale');
        if (l.accepts_offers === false) fail('This seller does not take offers on this listing');
        if (away(l.seller_id)) fail('This seller is on holiday');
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
        new Set(ids).forEach(id => { const u = db.users.find(x => x.id === id); if (u) out[id] = { country: u.country_code || null, shipping: u.shipping || null } });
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

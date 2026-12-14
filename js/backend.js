/* Binderhouse accounts backend.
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
  const checkListing = r => {
    if (!(r.price >= 0.02 && r.price <= 100000)) fail('Price must be between €0.02 and €100,000');
    if (!(Number.isInteger(r.quantity) && r.quantity >= 0 && r.quantity <= 9999)) fail('Quantity must be 0 to 9,999');
  };

  /* ---------------- Supabase ---------------- */
  function supabaseBackend() {
    let sb, me = null, ready;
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
    const api = {
      mode: 'supabase', LANGS, providers: cfg.providers || [], apiBase: API_BASE,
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
        try { return await q(sb.from('profiles').update(pick(p, ['username', 'country', 'bio'])).eq('id', uid()).select().single()) }
        catch (e) { if (/duplicate|unique/i.test(e.message)) fail('That username is taken'); throw e }
      },
      async cardListings(game, key) {
        return q(sb.from('listings').select('*, seller:profiles(username,country)').eq('game', game).eq('card_key', key)
          .eq('status', 'active').gt('quantity', 0).order('price').limit(50));
      },
      async myListings() { return q(sb.from('listings').select('*').eq('seller_id', uid()).neq('status', 'removed').order('created_at', { ascending: false }).limit(1000)) },
      async addListing(r) {
        const row = { ...pick(r, [...CARD_FIELDS, 'condition', 'language', 'foil', 'price', 'quantity']), seller_id: uid() };
        checkListing(row); return q(sb.from('listings').insert(row).select().single());
      },
      async updateListing(id, p) { const row = pick(p, ['price', 'quantity']); checkListing({ price: 1, quantity: 1, ...row }); return q(sb.from('listings').update(row).eq('id', id).select().single()) },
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
      async purchases() { return q(sb.from('orders').select('*, seller:profiles!orders_seller_id_fkey(username,country)').eq('buyer_id', uid()).order('created_at', { ascending: false }).limit(500)) },
      async sales() { return q(sb.from('orders').select('*, buyer:profiles!orders_buyer_id_fkey(username,country)').eq('seller_id', uid()).order('created_at', { ascending: false }).limit(500)) },
      async setStatus(id, status) { return q(sb.rpc('set_order_status', { p_order: id, p_status: status })) },
      async listKeys() { uid(); return q(sb.from('api_keys').select('id,name,prefix,scopes,third_party,created_at,last_used_at').is('revoked_at', null).order('created_at', { ascending: false })) },
      async createKey(name, scopes, thirdParty) { uid(); return q(sb.rpc('create_api_key', { p_name: name, p_scopes: scopes, p_third_party: !!thirdParty })) },
      async revokeKey(id) { await q(sb.rpc('revoke_api_key', { p_id: id })) },
    };
    return api;
  }

  /* ---------------- Demo: this browser only ---------------- */
  function demoBackend() {
    const DB = 'bh-demo-db', SES = 'bh-demo-session';
    const read = () => { try { return JSON.parse(localStorage.getItem(DB)) || null } catch (e) { return null } };
    let db = read() || { seq: 1, users: [], listings: [], wishlist: [], orders: [] };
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
    const pub = u => ({ id: u.id, username: u.username, country: u.country || null, bio: u.bio || null, created_at: u.created_at });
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
        Object.assign(u, pick(p, ['username', 'country', 'bio'])); save(); return pub(u);
      },
      async cardListings(game, key) {
        fresh(); return db.listings.filter(l => l.game === game && l.card_key === key && l.status === 'active' && l.quantity > 0)
          .sort((a, b) => a.price - b.price).slice(0, 50).map(l => ({ ...l, seller: prof(l.seller_id) }));
      },
      async myListings() { fresh(); return db.listings.filter(l => l.seller_id === uid() && l.status !== 'removed').sort((a, b) => b.id - a.id) },
      async addListing(r) {
        const row = { ...pick(r, [...CARD_FIELDS, 'condition', 'language', 'foil', 'price', 'quantity']) }; checkListing(row); fresh();
        const l = { id: db.seq++, seller_id: uid(), status: 'active', created_at: now(), updated_at: now(), language: 'EN', foil: false, ...row };
        db.listings.push(l); save(); return l;
      },
      async updateListing(id, p) {
        const row = pick(p, ['price', 'quantity']); checkListing({ price: 1, quantity: 1, ...row }); fresh();
        const l = db.listings.find(x => x.id === id && x.seller_id === uid()) || fail('Listing not found');
        Object.assign(l, row, { updated_at: now() }); save(); return l;
      },
      async removeListing(id) { fresh(); const l = db.listings.find(x => x.id === id && x.seller_id === uid()); if (l) { l.status = 'removed'; save() } },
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
        db.listings.forEach(l => { const k = l.game + '|' + l.card_key; if (want.has(k) && l.status === 'active' && l.quantity > 0 && !(out[k] <= l.price)) out[k] = l.price });
        return out;
      },
      async buy(id, qty) {
        await wait(); fresh(); const me_ = uid();
        if (!(qty >= 1)) fail('Quantity must be 1 or more');
        const l = db.listings.find(x => x.id === id);
        if (!l || l.status !== 'active') fail('This listing is no longer for sale');
        if (l.seller_id === me_) fail('You cannot buy your own listing');
        if (l.quantity < qty) fail(`Only ${l.quantity} left`);
        l.quantity -= qty;
        const o = { id: db.seq++, buyer_id: me_, seller_id: l.seller_id, listing_id: l.id, ...pick(l, [...CARD_FIELDS, 'condition', 'language', 'foil']), unit_price: l.price, quantity: qty, total: +(l.price * qty).toFixed(2), status: 'placed', created_at: now(), updated_at: now() };
        db.orders.push(o); save(); return o;
      },
      async purchases() { fresh(); return db.orders.filter(o => o.buyer_id === uid()).sort((a, b) => b.id - a.id).map(o => ({ ...o, seller: prof(o.seller_id) })) },
      async sales() { fresh(); return db.orders.filter(o => o.seller_id === uid()).sort((a, b) => b.id - a.id).map(o => ({ ...o, buyer: prof(o.buyer_id) })) },
      async setStatus(id, status) {
        fresh(); const me_ = uid(), o = db.orders.find(x => x.id === id && (x.buyer_id === me_ || x.seller_id === me_)) || fail('Order not found');
        const ok = (status === 'shipped' && me_ === o.seller_id && o.status === 'placed') || (status === 'received' && me_ === o.buyer_id && o.status === 'shipped') || (status === 'cancelled' && o.status === 'placed');
        if (!ok) fail(`This order cannot change from ${o.status} to ${status}`);
        if (status === 'cancelled') { const l = db.listings.find(x => x.id === o.listing_id); if (l) l.quantity += o.quantity }
        o.status = status; o.updated_at = now(); save(); return o;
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
    };
    return api;
  }

  window.BH = cfg.supabaseUrl && cfg.supabaseAnonKey ? supabaseBackend() : demoBackend();
})();

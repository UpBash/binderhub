// Binderhub payments: the HTTP layer between the website, Stripe and the database.
//
// Money flow (Stripe Connect, "separate charges and transfers"):
//   1. POST /checkout   the buyer's cards are reserved (pay_reserve) and a Stripe Checkout page is opened.
//   2. Stripe calls POST /webhook when the payment succeeds (orders become "placed", money is held)
//      or the checkout expires (cards go back on sale).
//   3. When the buyer confirms arrival (or 14 days after shipping) the database queues a transfer of
//      the seller's share; a cancelled paid order queues a refund. POST /jobs carries those out.
//   Sellers connect a Stripe Express account with POST /connect before their cards can be paid for.
//
// The rules (stock, who may do what, amounts) live in the database; this file only talks to Stripe.

type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>;
type Env = (name: string) => string | undefined;

const STATUS: Record<string, number> = { BH401: 401, BH403: 403, BH404: 404, BH409: 409, BH422: 422 };
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });

class PayError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// Stripe's API takes form encoding with bracketed keys: metadata[payment_id]=1, line_items[0][quantity]=2
function form(obj: Record<string, unknown>, prefix = '', out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Stripe-Signature: t=<unix time>,v1=<hex HMAC-SHA256 of "t.body"> (several v1 while a secret is being rolled)
export async function verifyStripe(body: string, header: string | null, secret: string, now = Date.now(), tolerance = 300) {
  if (!header) return false;
  const parts = header.split(',').map((p) => p.split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !/^\d+$/.test(t) || !sigs.length) return false;
  if (Math.abs(now / 1000 - Number(t)) > tolerance) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`)));
  return sigs.some((s) => sameText(s, want));
}

export function makeHandler(sql: Sql, env: Env, fetchFn: typeof fetch = fetch) {
  const stripeBase = (env('STRIPE_API_BASE') || 'https://api.stripe.com').replace(/\/$/, '');
  const feePercent = Number(env('PLATFORM_FEE_PERCENT') ?? '3');
  const site = (env('SITE_URL') || '').replace(/#.*$/, '');

  async function stripe(method: string, path: string, params?: Record<string, unknown>, idempotencyKey?: string) {
    const key = env('STRIPE_SECRET_KEY');
    if (!key) throw new PayError(503, 'Payments are not set up yet');
    const body = params ? form(params).toString() : undefined;
    const url = `${stripeBase}/v1/${path}` + (method === 'GET' && body ? `?${body}` : '');
    const headers: Record<string, string> = { Authorization: `Bearer ${key}`, 'Stripe-Version': '2024-06-20' };
    if (method !== 'GET') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const r = await fetchFn(url, { method, headers, body: method === 'GET' ? undefined : body });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new PayError(502, data?.error?.message || `Stripe answered ${r.status}`);
      (e as unknown as { stripeCode: string }).stripeCode = data?.error?.code || '';
      throw e;
    }
    return data;
  }

  // who is calling: the website sends the signed-in user's Supabase token
  async function user(req: Request): Promise<string> {
    const auth = req.headers.get('Authorization') || '';
    if (!/^Bearer \S+$/.test(auth)) throw new PayError(401, 'Sign in first');
    const r = await fetchFn(`${env('SUPABASE_URL')}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: env('SUPABASE_ANON_KEY') || '' },
    });
    if (!r.ok) throw new PayError(401, 'Sign in first');
    const u = await r.json();
    if (!u?.id) throw new PayError(401, 'Sign in first');
    return u.id;
  }

  function backTo(hash: string) {
    if (!site) throw new PayError(503, 'Payments are not set up yet (SITE_URL is missing)');
    return `${site}#${hash}`;
  }

  async function checkout(req: Request) {
    if (!env('STRIPE_SECRET_KEY')) throw new PayError(503, 'Payments are not set up yet');
    const uid = await user(req);
    const body = await req.json().catch(() => null);
    const items = body?.items;
    if (!Array.isArray(items) || !items.length || items.length > 100) throw new PayError(422, 'Send 1 to 100 items');
    for (const it of items) {
      if (!Number.isInteger(it?.listing_id) || !Number.isInteger(it?.qty) || it.qty < 1) {
        throw new PayError(422, 'Each item needs a listing_id and a qty');
      }
    }
    // offer_id: an accepted price offer, bought at its price (the database checks it)
    // tracked / untracked_ok: the buyer's postage choice for that seller's parcel; pickup: collect it at the seller's store
    const clean = items.map((it: { listing_id: number; qty: number; offer_id?: number; tracked?: boolean; untracked_ok?: boolean; pickup?: boolean }) => ({
      listing_id: it.listing_id, qty: it.qty, ...(Number.isInteger(it.offer_id) ? { offer_id: it.offer_id } : {}),
      ...(it.tracked === true ? { tracked: true } : {}), ...(it.untracked_ok === true ? { untracked_ok: true } : {}), ...(it.pickup === true ? { pickup: true } : {}) }));
    const [{ r }] = await sql`select public.pay_reserve(${uid}::uuid, ${JSON.stringify(clean)}::text::jsonb, ${feePercent}) as r`;
    const res = r as { payment_id: number; amount_cents: number; lines: { name: string; description: string; qty: number; unit_cents: number }[] };
    const expires = Math.floor(Date.now() / 1000) + 30 * 60; // Stripe's shortest checkout lifetime
    let session;
    try {
      session = await stripe('POST', 'checkout/sessions', {
        mode: 'payment',
        success_url: backTo('account/purchases'),
        cancel_url: backTo('account/purchases'),
        expires_at: expires,
        client_reference_id: String(res.payment_id),
        metadata: { payment_id: res.payment_id },
        payment_intent_data: { transfer_group: `pay_${res.payment_id}`, metadata: { payment_id: res.payment_id } },
        line_items: Object.fromEntries(res.lines.map((l, i) => [i, {
          quantity: l.qty,
          price_data: {
            currency: 'eur',
            unit_amount: l.unit_cents,
            product_data: { name: l.name.slice(0, 250), description: (l.description || '').slice(0, 500) || undefined },
          },
        }])),
      }, `checkout-${res.payment_id}`);
    } catch (e) {
      // Stripe refused: give the cards back at once
      await sql`select public.pay_attach_session(${res.payment_id}, ${'failed_' + res.payment_id}, null, now())`;
      await sql`select public.pay_expired(${'failed_' + res.payment_id})`;
      throw e;
    }
    await sql`select public.pay_attach_session(${res.payment_id}, ${session.id}, ${session.url}, to_timestamp(${expires}))`;
    return json(200, { url: session.url, payment_id: res.payment_id, amount_cents: res.amount_cents });
  }

  // sellers: open (or continue) Stripe's onboarding for payouts
  async function connect(req: Request) {
    const uid = await user(req);
    const [{ a }] = await sql`select public.pay_account(${uid}::uuid) as a`;
    const acct = a as { stripe_account: string | null; payouts_enabled: boolean } | null;
    if (!acct) throw new PayError(404, 'Profile not found');
    let id = acct.stripe_account;
    if (!id) {
      const made = await stripe('POST', 'accounts', {
        type: 'express',
        capabilities: { transfers: { requested: true } },
        metadata: { user_id: uid },
      }, `account-${uid}`);
      id = made.id as string;
      await sql`select public.pay_set_account(${uid}::uuid, ${id}, false)`;
    }
    const link = await stripe('POST', 'account_links', {
      account: id,
      type: 'account_onboarding',
      refresh_url: backTo('account/payouts'),
      return_url: backTo('account/payouts'),
    });
    return json(200, { url: link.url });
  }

  async function connectStatus(req: Request) {
    const uid = await user(req);
    const [{ a }] = await sql`select public.pay_account(${uid}::uuid) as a`;
    const acct = a as { stripe_account: string | null } | null;
    if (!acct?.stripe_account) return json(200, { connected: false, payouts_enabled: false });
    const s = await stripe('GET', `accounts/${encodeURIComponent(acct.stripe_account)}`);
    const ok = accountReady(s);
    await sql`select public.pay_set_account(${uid}::uuid, null, ${ok})`;
    return json(200, { connected: true, payouts_enabled: ok, details_submitted: !!s.details_submitted });
  }
  const accountReady = (s: Record<string, any>) => !!s.payouts_enabled && s.capabilities?.transfers === 'active';

  // transfers to sellers and refunds to buyers, queued by the database
  async function jobs(req: Request) {
    // This worker can execute money movement. Never let an ordinary signed-in user trigger it.
    const cron = env('CRON_SECRET');
    const given = req.headers.get('x-cron-secret');
    if (!cron) throw new PayError(503, 'Payment worker is not configured');
    if (!given || !sameText(given, cron)) throw new PayError(401, 'Invalid worker credential');
    const [{ j }] = await sql`select public.pay_jobs_claim(20) as j`;
    const list = j as { id: number; kind: string; order_id: number; payment_id: number; amount_cents: number;
      destination: string | null; payment_intent: string | null; charge: string | null }[];
    const done = [];
    for (const job of list) {
      try {
        let out;
        if (job.kind === 'transfer') {
          if (!job.destination) throw new Error('The seller has no Stripe account');
          out = await stripe('POST', 'transfers', {
            amount: job.amount_cents, currency: 'eur', destination: job.destination,
            source_transaction: job.charge || undefined, transfer_group: `pay_${job.payment_id}`,
            metadata: { order_id: job.order_id },
          }, `job-${job.id}`);
        } else {
          out = await stripe('POST', 'refunds', {
            payment_intent: job.payment_intent, amount: job.amount_cents, metadata: { order_id: job.order_id },
          }, `job-${job.id}`);
        }
        await sql`select public.pay_job_done(${job.id}, true, ${out.id}, null)`;
        done.push({ id: job.id, ok: true });
      } catch (e) {
        await sql`select public.pay_job_done(${job.id}, false, null, ${String((e as Error).message).slice(0, 500)})`;
        done.push({ id: job.id, ok: false });
      }
    }
    return json(200, { jobs: done });
  }

  async function webhook(req: Request) {
    const secret = env('STRIPE_WEBHOOK_SECRET');
    if (!secret) throw new PayError(503, 'Payments are not set up yet');
    const body = await req.text();
    if (!(await verifyStripe(body, req.headers.get('Stripe-Signature'), secret))) throw new PayError(400, 'Bad signature');
    const ev = JSON.parse(body);
    const obj = ev?.data?.object || {};
    if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') {
      if (obj.payment_status === 'paid') {
        const pi = await stripe('GET', `payment_intents/${encodeURIComponent(obj.payment_intent)}`);
        await sql`select public.pay_completed(${obj.id}, ${obj.payment_intent}, ${pi.latest_charge || null})`;
      }
    } else if (ev.type === 'checkout.session.expired' || ev.type === 'checkout.session.async_payment_failed') {
      await sql`select public.pay_expired(${obj.id})`;
    } else if (ev.type === 'account.updated') {
      await sql`select public.pay_account_updated(${obj.id}, ${accountReady(obj)})`;
    }
    return json(200, { received: true });
  }

  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const path = new URL(req.url).pathname.replace(/^.*\/pay(?=\/|$)/, '').replace(/\/$/, '') || '/';
    try {
      if (req.method !== 'POST') throw new PayError(405, 'Use POST');
      if (path === '/checkout') return await checkout(req);
      if (path === '/connect') return await connect(req);
      if (path === '/connect/status') return await connectStatus(req);
      if (path === '/jobs') return await jobs(req);
      if (path === '/webhook') return await webhook(req);
      throw new PayError(404, 'Not found');
    } catch (e) {
      const err = e as { status?: number; code?: string; message?: string };
      if (e instanceof PayError) return json(e.status, { error: e.message });
      if (err.code && STATUS[err.code]) return json(STATUS[err.code], { error: err.message });
      console.error(e);
      return json(500, { error: 'Something went wrong' });
    }
  };
}

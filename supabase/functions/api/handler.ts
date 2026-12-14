// Binderhouse seller API: the HTTP layer.
// Every request: read the key, check it and count it (api_authenticate), check the key's scope for the
// route, then call one api_* database function for the key's owner. The database holds all the rules.

type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>;

const GAMES = ['yugioh', 'pokemon', 'magic', 'onepiece'];
const STATUS: Record<string, number> = { BH401: 401, BH403: 403, BH404: 404, BH409: 409, BH422: 422, BH429: 429 };
// database errors caused by bad input
const INPUT = new Set(['22P02', '22003', '22007', '22008', '23502', '23514', '22023', '22004']);
const CHECKS: Record<string, string> = {
  listings_price_check: 'price must be between 0.02 and 100000',
  listings_quantity_check: 'quantity must be 0 to 9999',
  listings_condition_check: 'condition must be one of MT, NM, EX, GD, LP, PL, PO',
  listings_language_check: 'language must be a two-letter code such as EN',
  listings_game_check: `game must be one of ${GAMES.join(', ')}`,
};

class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
const bad = (m: string) => new ApiError(422, 'invalid_request', m);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, X-Api-Key, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset',
};
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra } });

function intParam(q: URLSearchParams, name: string): number | null {
  const v = q.get(name);
  if (v === null || v === '') return null;
  if (!/^\d+$/.test(v)) throw bad(`${name} must be a whole number`);
  return Number(v);
}
function dateParam(q: URLSearchParams, name: string): string | null {
  const v = q.get(name);
  if (!v) return null;
  if (isNaN(Date.parse(v))) throw bad(`${name} must be a date such as 2026-12-01T00:00:00Z`);
  return new Date(v).toISOString();
}
function gameParam(q: URLSearchParams): string | null {
  const g = q.get('game');
  if (g && !GAMES.includes(g)) throw bad(`game must be one of ${GAMES.join(', ')}`);
  return g || null;
}
async function body(req: Request, key: string): Promise<unknown[]> {
  const text = await req.text();
  if (text.length > 1_000_000) throw new ApiError(413, 'too_large', 'Request body is over 1 MB');
  let b: unknown;
  try { b = JSON.parse(text || 'null'); } catch { throw bad('Body must be JSON'); }
  if (Array.isArray(b)) return b;
  if (b && typeof b === 'object') {
    const inner = (b as Record<string, unknown>)[key];
    return Array.isArray(inner) ? inner : [b];
  }
  throw bad(`Send a JSON object, an array, or {"${key}": [...]}`);
}

export function makeHandler(sql: Sql) {
  const one = async (q: Promise<Record<string, unknown>[]>) => Object.values((await q)[0])[0];

  return async function handle(req: Request): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    // served at .../functions/v1/api/v1/<route> on Supabase, or /v1/<route> behind your own domain
    // the last /v1 is the API version; Supabase's own address has a /v1 before it
    const m = url.pathname.match(/^.*\/v1(?=\/|$)/);
    const parts = (m ? url.pathname.slice(m[0].length) : '').split('/').filter(Boolean);
    const route = `${req.method} /${parts.map(p => (/^\d+$/.test(p) ? ':id' : p)).join('/')}`;
    const id = parts.find(p => /^\d+$/.test(p));
    let limits: Record<string, string> = {};
    try {
      const auth = req.headers.get('authorization') || '';
      const token = (auth.match(/^Bearer\s+(.+)$/i)?.[1] || req.headers.get('x-api-key') || '').trim();
      if (!token) throw new ApiError(401, 'unauthorized', 'Send your key as "Authorization: Bearer bh_live_..."');

      const ROUTES: Record<string, [string | null, () => Promise<unknown>]> = {
        'GET /me': [null, async () => ({ data: { ...(await one(sql`select public.api_me(${me})`)) as object, key: { name: key.name, scopes: key.scopes, third_party: key.third_party } } })],
        'GET /listings': ['listings:read', () => one(sql`select public.api_listings(${me}, ${gameParam(url.searchParams)}, ${url.searchParams.get('status')}, ${dateParam(url.searchParams, 'updated_since')}, ${intParam(url.searchParams, 'limit')}, ${intParam(url.searchParams, 'cursor')})`)],
        'POST /listings': ['listings:write', async () => one(sql`select public.api_create_listings(${me}, ${JSON.stringify(await body(req, 'listings'))}::text::jsonb)`)],
        'PATCH /listings': ['listings:write', async () => one(sql`select public.api_update_listings(${me}, ${JSON.stringify(await body(req, 'listings'))}::text::jsonb)`)],
        'PATCH /listings/:id': ['listings:write', async () => {
          const b = (await body(req, 'listing'))[0] as Record<string, unknown>;
          const r = await one(sql`select public.api_update_listings(${me}, ${JSON.stringify([{ ...b, id: Number(id) }])}::text::jsonb)`) as { data: unknown[] };
          return { data: r.data[0] };
        }],
        'DELETE /listings/:id': ['listings:write', async () => {
          const r = await one(sql`select public.api_update_listings(${me}, ${JSON.stringify([{ id: Number(id), status: 'removed' }])}::text::jsonb)`) as { data: unknown[] };
          return { data: r.data[0] };
        }],
        'GET /orders': ['orders:read', () => one(sql`select public.api_orders(${me}, ${url.searchParams.get('role')}, ${url.searchParams.get('status')}, ${dateParam(url.searchParams, 'updated_since')}, ${intParam(url.searchParams, 'limit')}, ${intParam(url.searchParams, 'cursor')})`)],
        'POST /orders/:id/ship': ['orders:write', async () => ({ data: await one(sql`select public.api_set_order_status(${me}, ${Number(id)}, 'shipped')`) })],
        'POST /orders/:id/cancel': ['orders:write', async () => ({ data: await one(sql`select public.api_set_order_status(${me}, ${Number(id)}, 'cancelled')`) })],
        'POST /orders/:id/received': ['orders:write', async () => ({ data: await one(sql`select public.api_set_order_status(${me}, ${Number(id)}, 'received')`) })],
      };
      const hit = ROUTES[route];
      if (!hit) throw new ApiError(404, 'not_found', `No route ${route}. See the API reference for the list.`);

      const key = await one(sql`select public.api_authenticate(${token})`) as { user_id: string; name: string; scopes: string[]; third_party: boolean; limit: number; remaining: number; reset: number };
      const me = key.user_id;
      limits = { 'X-RateLimit-Limit': String(key.limit), 'X-RateLimit-Remaining': String(key.remaining), 'X-RateLimit-Reset': String(key.reset) };
      if (hit[0] && !key.scopes.includes(hit[0])) throw new ApiError(403, 'forbidden', `This key does not have the ${hit[0]} scope`);

      const out = await hit[1]();
      return json(route.startsWith('POST /listings') ? 201 : 200, out, limits);
    } catch (e) {
      if (e instanceof ApiError) return json(e.status, { error: { code: e.code, message: e.message } }, limits);
      const err = e as { code?: string; message?: string; constraint_name?: string };
      const code = err.code || '';
      if (STATUS[code]) {
        const s = STATUS[code];
        const extra = s === 429 ? { ...limits, 'Retry-After': String(60 - new Date().getUTCSeconds()) } : limits;
        return json(s, { error: { code: { 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 422: 'invalid_request', 429: 'rate_limited' }[s], message: err.message } }, extra);
      }
      if (INPUT.has(code)) {
        return json(422, { error: { code: 'invalid_request', message: (err.constraint_name && CHECKS[err.constraint_name]) || err.message } }, limits);
      }
      console.error(e);
      return json(500, { error: { code: 'server_error', message: 'Something went wrong on our side. Try again.' } }, limits);
    }
  };
}

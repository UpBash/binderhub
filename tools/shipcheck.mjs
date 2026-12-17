#!/usr/bin/env node
// Compare the shipping quotes of js/shipping.js with public._ship_quote in the database on random baskets.
// The database must have supabase/schema.sql loaded. Prints the first differences, exits 1 if there are any.
//
// Usage: node tools/shipcheck.mjs "<psql command>" [cases] [seed]
//   e.g. node tools/shipcheck.mjs "psql postgresql://postgres:...@db.<project>.supabase.co:5432/postgres" 3000
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = new URL('..', import.meta.url).pathname;
const ship = require(root + 'js/shipping.js');
const data = JSON.parse(readFileSync(root + 'data/shipping.json', 'utf8'));
const [psql, nArg, seedArg] = process.argv.slice(2);
if (!psql) { console.error('Usage: node tools/shipcheck.mjs "<psql command>" [cases] [seed]'); process.exit(2); }
const N = +nArg || 3000;

let seed = +seedArg || 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = a => a[Math.floor(rnd() * a.length)];
const countries = [...data.eu, ...data.europe, ...data.world];
const presetIds = Object.values(data.countries).flatMap(c => c.methods.map(m => m.id));
// test with a PLN rate too, so the conversion is compared (the real file may leave it unset)
const fxData = { ...data, fx: { ...data.fx, PLN: 0.2347 } };

function randomSettings() {
  if (rnd() < 0.3) return null;
  const s = {};
  if (rnd() < 0.4) s.untracked_max = pick([0, 10, 25, 49.99, 100, null]);
  if (rnd() < 0.3) s.free_over = pick([1, 15, 30.5, 100, null]);
  if (rnd() < 0.4) s.handling = pick([0, 0.3, 0.5, 1.25, 2]);
  if (rnd() < 0.4) s.off = presetIds.filter(() => rnd() < 0.2);
  if (rnd() < 0.4) {
    s.custom = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, i) => ({
      name: 'Own ' + i, zones: [pick(['domestic', 'eu', 'europe', 'world', pick(countries)])],
      tracked: rnd() < 0.5, max_cards: pick([1, 3, 10, 50, 500]), price: pick([0, 1.1, 2.55, 3.5, 9.99]),
    }));
  }
  return ship.clean(s); // what the website would save
}

const cases = Array.from({ length: N }, () => ({
  d: rnd() < 0.5 ? 'fx' : 'real',
  from: rnd() < 0.85 ? pick([...Object.keys(data.countries), 'PL']) : pick(countries),
  s: randomSettings(),
  to: pick(countries),
  cards: pick([1, 2, 3, 4, 12, 13, 40, 41, 75, 100, 101, 250, 300, 301, 999, 1000, 1001, Math.ceil(rnd() * 600)]),
  value: pick([0.02, 1, 9.99, 24.99, 25, 25.01, 30, 30.5, 99, 100, 250, Math.round(rnd() * 30000) / 100]),
  tracked: rnd() < 0.25,
}));

const body = JSON.stringify({ real: data, fx: fxData, cases });
if (body.includes('$sc$')) throw new Error('unexpected marker in data');
const sql = `select coalesce(jsonb_agg(public._ship_quote(x.d -> (c ->> 'd'), c ->> 'from', c -> 's', c ->> 'to',
  (c ->> 'cards')::int, (c ->> 'value')::numeric, (c ->> 'tracked')::boolean) order by i), '[]')
from (select $sc$${body}$sc$::jsonb as d) x, jsonb_array_elements(x.d -> 'cases') with ordinality as t(c, i);`;
const out = execSync(`${psql} -X -At -v ON_ERROR_STOP=1`, { input: sql, maxBuffer: 1 << 28 }).toString();
const db = JSON.parse(out.trim());

let bad = 0;
const norm = q => q.error ? { error: q.error } : {
  cost: Number(q.cost).toFixed(2), method: q.method, tracked: q.tracked, zone: q.zone,
  grams: Number(q.grams), mm: Number(q.mm), free: q.free, warn: q.warn || null,
  limit: Number(q.limit), need: q.need, can_track: q.can_track,
};
cases.forEach((c, i) => {
  const js = norm(ship.quote(c.d === 'fx' ? fxData : data, { country: c.from, shipping: c.s }, c.to, c.cards, c.value, c.tracked));
  const sq = norm(db[i]);
  if (JSON.stringify(js) !== JSON.stringify(sq)) {
    if (++bad <= 10) console.log('DIFF', JSON.stringify(c), '\n  js ', JSON.stringify(js), '\n  sql', JSON.stringify(sq));
  }
});
const quoted = db.filter(q => !q.error).length;
console.log(`${N} baskets, ${quoted} with a quote, ${N - quoted} refused; ${bad} differences`);
process.exit(bad ? 1 : 0);

// Binderhouse payments (Stripe Connect). Deploy: supabase functions deploy pay --no-verify-jwt
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SITE_URL, CRON_SECRET, PLATFORM_FEE_PERCENT (default 3)
import postgres from 'npm:postgres@3.4.5';
import { makeHandler } from './handler.ts';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 5, prepare: false, idle_timeout: 20 });
Deno.serve(makeHandler(sql as never, (n) => Deno.env.get(n)));

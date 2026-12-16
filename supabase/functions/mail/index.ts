// Binderhub emails. Deploy: supabase functions deploy mail --no-verify-jwt
// Secrets: RESEND_API_KEY, CRON_SECRET (the same one as the payments service), SITE_URL; optional MAIL_FROM, SITE_NAME
import postgres from 'npm:postgres@3.4.5';
import { makeHandler } from './handler.ts';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 2, prepare: false, idle_timeout: 20 });
Deno.serve(makeHandler(sql as never, (n) => Deno.env.get(n)));

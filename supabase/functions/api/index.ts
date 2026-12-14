// Supabase Edge Function entry point. Deploy with:
//   supabase functions deploy api --no-verify-jwt
// (--no-verify-jwt because callers use Binderhouse API keys, not Supabase sign-in tokens.)
// SUPABASE_DB_URL is set by Supabase for every Edge Function.
import postgres from 'npm:postgres@3.4.5';
import { makeHandler } from './handler.ts';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 5, prepare: false, idle_timeout: 20 });
Deno.serve(makeHandler(sql as never));

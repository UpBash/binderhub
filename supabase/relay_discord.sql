-- Optional. Enable pg_net and store relay_discord_webhook and relay_site_url in Vault first.
begin;
create or replace function public.relay_discord() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare hook text; site text; summary text;
begin
 if not new.broadcast then return new; end if;
 select decrypted_secret into hook from vault.decrypted_secrets where name='relay_discord_webhook';
 select decrypted_secret into site from vault.decrypted_secrets where name='relay_site_url';
 if hook is null or hook !~ '^https://discord[.]com/api/webhooks/[0-9]+/[a-zA-Z0-9_-]+$'
    or site is null or site !~ '^https://[a-zA-Z0-9.-]+/?$' then return new; end if;
 select string_agg(value||' × '||regexp_replace(key,'[^[:alnum:] -]','','g'),', ')
 into summary from (select key,value from jsonb_each_text(new.items) order by value::int desc,key limit 3) t;
 perform net.http_post(url=>hook,body=>jsonb_build_object(
   'allowed_mentions',jsonb_build_object('parse','[]'::jsonb),
   'content','Card Relay · Wanted · €'||(new.budget/100.0)::numeric(10,2)||' total · '||
    left(summary,180)||case when new.whole then ' · Whole list only' else ' · Partial offers welcome' end||
    chr(10)||rtrim(site,'/')||'/#relay/'||new.id));
 return new;
exception when others then
 raise warning 'Discord delivery could not be queued for request %',new.id;
 return new;
end $$;
revoke all on function public.relay_discord() from public,anon,authenticated;
drop trigger if exists relay_share on public.relay_requests;
create trigger relay_share after insert on public.relay_requests for each row execute function public.relay_discord();
commit;

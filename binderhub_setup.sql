-- Binderhub: full database setup. Paste all of this into Supabase SQL Editor -> New query -> Run. Safe to run again.
-- Binderhub database schema for Supabase.
-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to run again: it drops and recreates only Binderhub's own functions and policies.

-- ---------- access for the site's roles ----------
-- Older Supabase projects gave the API roles every right on new tables in "public" by default; newer ones
-- give none. Grant them explicitly here, for every object this script creates (also on a second run), and
-- let the revoke/grant lines further down narrow them, so the result is the same on old and new projects.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
grant execute on all functions in schema public to anon, authenticated, service_role;

-- ---------- profiles: one per account, public ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  username text not null check (username ~ '^[A-Za-z0-9_]{3,20}$'),
  country text check (country is null or length(country) <= 40),
  bio text check (bio is null or length(bio) <= 300),
  created_at timestamptz not null default now()
);
create unique index if not exists profiles_username_lower on public.profiles (lower(username));

-- ---------- listings: cards for sale ----------
create table if not exists public.listings (
  id bigint generated always as identity primary key,
  seller_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  game text not null check (game in ('yugioh', 'pokemon', 'magic', 'onepiece', 'dbsfw', 'dbsm')),
  card_key text not null check (length(card_key) <= 300),
  card_name text not null check (length(card_name) <= 200),
  set_code text check (length(set_code) <= 40),
  set_name text check (length(set_name) <= 200),
  number text check (length(number) <= 40),
  version text check (length(version) <= 200),
  condition text not null check (condition in ('MT', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO')),
  language text not null default 'EN' check (language ~ '^[A-Z]{2}$'),
  foil boolean not null default false,
  price numeric(10, 2) not null check (price >= 0.02 and price <= 100000),
  quantity int not null check (quantity between 0 and 9999),
  status text not null default 'active' check (status in ('active', 'removed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists listings_card on public.listings (game, card_key) where status = 'active' and quantity > 0;
-- the seller may refuse price offers on a listing (see "Price offers" at the end)
alter table public.listings add column if not exists accepts_offers boolean not null default true;
create index if not exists listings_seller on public.listings (seller_id);

-- ---------- wishlist: private to each account ----------
create table if not exists public.wishlist (
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  game text not null check (game in ('yugioh', 'pokemon', 'magic', 'onepiece', 'dbsfw', 'dbsm')),
  card_key text not null check (length(card_key) <= 300),
  card_name text not null check (length(card_name) <= 200),
  set_code text check (length(set_code) <= 40),
  set_name text check (length(set_name) <= 200),
  number text check (length(number) <= 40),
  version text check (length(version) <= 200),
  max_price numeric(10, 2) check (max_price is null or max_price > 0),
  created_at timestamptz not null default now(),
  primary key (user_id, game, card_key)
);

-- ---------- orders: one row per purchased listing ----------
create table if not exists public.orders (
  id bigint generated always as identity primary key,
  buyer_id uuid not null references public.profiles (id),
  seller_id uuid not null references public.profiles (id),
  listing_id bigint references public.listings (id) on delete set null,
  game text not null,
  card_key text not null,
  card_name text not null,
  set_code text,
  set_name text,
  number text,
  version text,
  condition text not null,
  language text not null,
  foil boolean not null,
  unit_price numeric(10, 2) not null,
  quantity int not null check (quantity > 0),
  total numeric(12, 2) not null,
  status text not null default 'placed' check (status in ('placed', 'shipped', 'received', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists orders_buyer on public.orders (buyer_id, created_at desc);
create index if not exists orders_seller on public.orders (seller_id, created_at desc);

-- ---------- payments: settings, columns and the job queue (functions are at the end) ----------
create table if not exists public.app_settings (
  id boolean primary key default true check (id),
  payments_required boolean not null default false
);
insert into public.app_settings (id) values (true) on conflict do nothing;
create table if not exists public.seller_accounts (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  stripe_account text unique not null,
  created_at timestamptz not null default now()
);
alter table public.profiles add column if not exists payouts_enabled boolean not null default false;
create table if not exists public.payments (
  id bigint generated always as identity primary key,
  buyer_id uuid not null references public.profiles (id),
  status text not null default 'open' check (status in ('open', 'paid', 'expired')),
  amount numeric(12, 2) not null,
  stripe_session text unique,
  checkout_url text,
  payment_intent text,
  charge text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
alter table public.orders add column if not exists payment_id bigint references public.payments (id);
alter table public.orders add column if not exists fee numeric(12, 2) not null default 0;
alter table public.orders add column if not exists payout text not null default 'none'
  check (payout in ('none', 'held', 'transferring', 'transferred', 'refunding', 'refunded', 'failed'));
alter table public.orders drop constraint if exists orders_status_check;
alter table public.orders add constraint orders_status_check
  check (status in ('awaiting_payment', 'placed', 'shipped', 'received', 'cancelled'));
create table if not exists public.payment_jobs (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('transfer', 'refund')),
  order_id bigint not null references public.orders (id),
  state text not null default 'pending' check (state in ('pending', 'running', 'done', 'failed')),
  tries int not null default 0,
  stripe_id text,
  error text,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  done_at timestamptz
);
create index if not exists payment_jobs_pending on public.payment_jobs (id) where state in ('pending', 'running');
-- a partial refund names its amount; empty means the whole order
alter table public.payment_jobs add column if not exists amount numeric(12, 2) check (amount is null or amount > 0);

-- ---------- shipping: where each account is, how sellers ship, and what each order paid for postage ----------
-- the postal presets themselves are one row loaded by supabase/shipping_data.sql (built from data/shipping.json)
create table if not exists public.shipping_data (
  id boolean primary key default true check (id),
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.profiles add column if not exists country_code text check (country_code ~ '^[A-Z]{2}$');
alter table public.profiles add column if not exists shipping jsonb;
-- holiday mode: while away (until the date, if one is set), the seller's listings are hidden and cannot be bought
alter table public.profiles add column if not exists away boolean not null default false;
alter table public.profiles add column if not exists away_until date;
alter table public.orders add column if not exists ship_group uuid;
-- tracking: the parcel's carrier and tracking number (the same on every order of a parcel), and when it was shipped
alter table public.orders add column if not exists tracking_carrier text check (tracking_carrier is null or tracking_carrier ~ '^[a-z0-9]{2,20}$');
alter table public.orders add column if not exists tracking_number text check (tracking_number is null or tracking_number ~ '^[A-Za-z0-9][A-Za-z0-9 -]{3,39}$');
alter table public.orders add column if not exists shipped_at timestamptz;
alter table public.orders add column if not exists shipping numeric(10, 2) not null default 0;
alter table public.orders add column if not exists ship_method text;
alter table public.orders add column if not exists ship_to text;
create index if not exists orders_ship_group on public.orders (ship_group);
-- special copies: first edition, signed by the artist, altered (painted or changed by hand); orders keep them
alter table public.listings add column if not exists first_ed boolean not null default false;
alter table public.listings add column if not exists signed boolean not null default false;
alter table public.listings add column if not exists altered boolean not null default false;
alter table public.orders add column if not exists first_ed boolean not null default false;
alter table public.orders add column if not exists signed boolean not null default false;
alter table public.orders add column if not exists altered boolean not null default false;
-- the buyer's postal address when the order was made, and money given back to the buyer (problems with an order)
alter table public.orders add column if not exists ship_address jsonb;
alter table public.orders add column if not exists refunded numeric(12, 2) not null default 0;
-- lots: one listing for many cards (a bundle). card_key is 'lot:…', lot_cards counts the cards for postage,
-- lot_items lists card names in it (optional), lot_note describes it. Orders keep lot and lot_cards.
alter table public.listings add column if not exists lot boolean not null default false;
alter table public.listings add column if not exists lot_cards int check (lot_cards is null or lot_cards between 2 and 5000);
alter table public.listings add column if not exists lot_items text[] not null default '{}';
alter table public.listings add column if not exists lot_note text check (lot_note is null or length(lot_note) <= 2000);
alter table public.listings drop constraint if exists listings_lot_ok;
alter table public.listings add constraint listings_lot_ok check (
  (lot and lot_cards is not null and card_key like 'lot:%' and cardinality(lot_items) <= 300)
  or (not lot and lot_cards is null and card_key not like 'lot:%' and cardinality(lot_items) = 0 and lot_note is null));
create index if not exists listings_lots on public.listings (game, created_at desc) where lot and status = 'active';
create index if not exists listings_lot_items on public.listings using gin (lot_items) where lot;
alter table public.orders add column if not exists lot boolean not null default false;
alter table public.orders add column if not exists lot_cards int;
-- store pickup (professional sellers only): the buyer collects the parcel, no postage
alter table public.orders add column if not exists pickup boolean not null default false;

-- ---------- updated_at ----------
create or replace function public.touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists listings_touch on public.listings;
create trigger listings_touch before update on public.listings for each row execute function public.touch();
drop trigger if exists orders_touch on public.orders;
create trigger orders_touch before update on public.orders for each row execute function public.touch();

-- ---------- a profile is made for every new account ----------
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  meta jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  wanted text := coalesce(meta ->> 'username', '');
  base text;
begin
  -- accounts made with Google or Facebook bring a name instead of a username: build one from it
  if wanted !~ '^[A-Za-z0-9_]{3,20}$' then
    base := coalesce(nullif(meta ->> 'full_name', ''), nullif(meta ->> 'name', ''), split_part(coalesce(new.email, ''), '@', 1));
    base := translate(base, 'ÀÁÂÃÄÅàáâãäåÇçÈÉÊËèéêëÌÍÎÏìíîïÑñÒÓÔÕÖØòóôõöøÙÚÛÜùúûüÝýÿŁłŚśŹźŻżĆćĘęĄąŃńŠšŽžČčŘřĎďŤťŇňŮůŐőŰű',
                             'AAAAAAaaaaaaCcEEEEeeeeIIIIiiiiNnOOOOOOooooooUUUUuuuuYyyLlSsZzZzCcEeAaNnSsZzCcRrDdTtNnUuOoUu');
    wanted := left(regexp_replace(regexp_replace(base, '[\s-]+', '_', 'g'), '[^A-Za-z0-9_]', '', 'g'), 15);
  end if;
  if wanted !~ '^[A-Za-z0-9_]{3,20}$' then
    wanted := 'user_' || substr(replace(new.id::text, '-', ''), 1, 8);
  end if;
  -- taken: add up to five tries of 4 random digits, then fall back to part of the account id
  for i in 1..6 loop
    exit when not exists (select 1 from public.profiles where lower(username) = lower(wanted));
    wanted := case when i < 6 then left(regexp_replace(wanted, '_\d{4}$', ''), 15) || '_' || lpad((floor(random() * 10000))::int::text, 4, '0')
                   else 'user_' || substr(replace(new.id::text, '-', ''), 1, 12) end;
  end loop;
  insert into public.profiles (id, username) values (new.id, wanted);
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- ---------- row level security ----------
alter table public.profiles enable row level security;
alter table public.listings enable row level security;
alter table public.wishlist enable row level security;
alter table public.orders enable row level security;

drop policy if exists "profiles are public" on public.profiles;
create policy "profiles are public" on public.profiles for select using (true);
drop policy if exists "edit own profile" on public.profiles;
create policy "edit own profile" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "active listings are public" on public.listings;
create policy "active listings are public" on public.listings for select
  using (seller_id = auth.uid() or (status = 'active' and not exists (
    select 1 from public.profiles p where p.id = listings.seller_id and p.away and (p.away_until is null or p.away_until > current_date))));
drop policy if exists "add own listings" on public.listings;
create policy "add own listings" on public.listings for insert to authenticated
  with check (seller_id = auth.uid());
drop policy if exists "edit own listings" on public.listings;
create policy "edit own listings" on public.listings for update to authenticated
  using (seller_id = auth.uid()) with check (seller_id = auth.uid());
drop policy if exists "delete own listings" on public.listings;
create policy "delete own listings" on public.listings for delete to authenticated
  using (seller_id = auth.uid());

drop policy if exists "own wishlist" on public.wishlist;
create policy "own wishlist" on public.wishlist for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- orders are read by their buyer and seller; they are only written by the two functions below
drop policy if exists "see own orders" on public.orders;
create policy "see own orders" on public.orders for select to authenticated
  using (buyer_id = auth.uid() or seller_id = auth.uid());

-- profile id, username format and created_at cannot be changed by the owner
revoke update on public.profiles from anon, authenticated;
grant update (username, country, bio, country_code, shipping, away, away_until) on public.profiles to authenticated;
create or replace function public.seller_away(p_seller uuid) returns boolean
language sql stable set search_path = public as $$
  select coalesce((select away and (away_until is null or away_until > current_date) from public.profiles where id = p_seller), false);
$$;
revoke insert, update, delete on public.orders from anon, authenticated;

-- ---------- buying: checks and takes stock in one locked step ----------
create or replace function public.buy_listing(p_listing bigint, p_qty int)
returns public.orders language plpgsql security definer set search_path = public as $$
declare
  r jsonb;
  o public.orders;
begin
  r := public.buy_cart(jsonb_build_array(jsonb_build_object('listing_id', p_listing, 'qty', p_qty)));
  select * into o from public.orders where id = (r -> 'order_ids' ->> 0)::bigint;
  return o;
end $$;

-- ---------- order status: seller ships, buyer confirms, either cancels before shipping ----------
-- one set of rules, used by the website (set_order_status) and by the seller API (api_set_order_status)
create or replace function public._order_status(p_user uuid, p_order bigint, p_status text)
returns public.orders language plpgsql security definer set search_path = public as $$
declare
  o public.orders;
begin
  if p_user is null then raise exception 'Sign in first' using errcode = 'BH401'; end if;
  select * into o from public.orders where id = p_order for update;
  if not found or (p_user <> o.buyer_id and p_user <> o.seller_id) then
    raise exception 'Order not found' using errcode = 'BH404';
  end if;
  if p_status = 'shipped' and p_user = o.seller_id and o.status = 'placed' then null;
  elsif p_status = 'received' and p_user = o.buyer_id and o.status = 'shipped' then null;
  elsif p_status = 'cancelled' and o.status = 'placed' then
    update public.listings set quantity = quantity + o.quantity where id = o.listing_id;
    if o.shipping > 0 then
      update public.orders t set shipping = t.shipping + o.shipping, ship_method = coalesce(t.ship_method, o.ship_method)
      where t.id = (select id from public.orders where ship_group = o.ship_group and id <> o.id
                      and status in ('awaiting_payment', 'placed', 'shipped') order by id limit 1);
      if found then
        update public.orders set shipping = 0 where id = o.id returning * into o;
      end if;
    end if;
    if o.payout = 'held' then
      insert into public.payment_jobs (kind, order_id) values ('refund', o.id);
      update public.orders set payout = 'refunding' where id = o.id;
    end if;
  else
    raise exception 'This order cannot change from % to %', o.status, p_status using errcode = 'BH409';
  end if;
  perform set_config('bh.actor', p_user::text, true);
  if p_status = 'received' and o.payout = 'held' then
    insert into public.payment_jobs (kind, order_id) values ('transfer', o.id);
    update public.orders set payout = 'transferring' where id = o.id;
  end if;
  update public.orders set status = p_status, shipped_at = case when p_status = 'shipped' then now() else shipped_at end
  where id = o.id returning * into o;
  return o;
end $$;
revoke all on function public._order_status(uuid, bigint, text) from public, anon, authenticated;

create or replace function public.set_order_status(p_order bigint, p_status text)
returns public.orders language sql security definer set search_path = public as $$
  select public._order_status(auth.uid(), p_order, p_status);
$$;

revoke all on function public.buy_listing(bigint, int) from public, anon;
revoke all on function public.set_order_status(bigint, text) from public, anon;
grant execute on function public.buy_listing(bigint, int) to authenticated;
grant execute on function public.set_order_status(bigint, text) to authenticated;

-- =====================================================================
-- Seller API
-- Keys are made on the website and shown once; only their SHA-256 hash is stored.
-- The API itself is the Edge Function in supabase/functions/api. It connects with the
-- database's own credentials and calls the api_* functions below, which nobody else can run.
-- =====================================================================
create table if not exists public.api_keys (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  name text not null check (length(name) between 1 and 60),
  prefix text not null,
  key_hash text not null unique,
  scopes text[] not null check (cardinality(scopes) > 0
    and scopes <@ array['listings:read', 'listings:write', 'orders:read', 'orders:write']),
  third_party boolean not null default false,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists api_keys_user on public.api_keys (user_id);
create table if not exists public.api_usage (
  key_id bigint not null references public.api_keys (id) on delete cascade,
  minute timestamptz not null,
  calls int not null default 0,
  primary key (key_id, minute)
);
alter table public.api_keys enable row level security;
alter table public.api_usage enable row level security;
drop policy if exists "see own keys" on public.api_keys;
create policy "see own keys" on public.api_keys for select to authenticated using (user_id = auth.uid());
revoke all on public.api_keys from anon, authenticated;
grant select (id, name, prefix, scopes, third_party, created_at, last_used_at, revoked_at) on public.api_keys to authenticated;
revoke all on public.api_usage from anon, authenticated;

-- website: make a key (the full key is returned this once) and revoke one
create or replace function public.create_api_key(p_name text, p_scopes text[], p_third_party boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  token text;
  k public.api_keys;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if not public.aal_ok() then raise exception 'Enter the code from your authenticator app first (sign out and in again)'; end if;
  if (select count(*) from public.api_keys where user_id = me and revoked_at is null) >= 20 then
    raise exception 'You can have 20 active keys. Revoke one first';
  end if;
  token := 'bh_live_' || replace(gen_random_uuid()::text, '-', '') || left(replace(gen_random_uuid()::text, '-', ''), 8);
  insert into public.api_keys (user_id, name, prefix, key_hash, scopes, third_party)
  values (me, coalesce(nullif(trim(p_name), ''), 'Untitled key'), left(token, 14),
          encode(sha256(convert_to(token, 'UTF8')), 'hex'), (select array_agg(distinct x) from unnest(p_scopes) x), coalesce(p_third_party, false))
  returning * into k;
  return jsonb_build_object('id', k.id, 'name', k.name, 'prefix', k.prefix, 'scopes', k.scopes,
    'third_party', k.third_party, 'created_at', k.created_at, 'token', token);
end $$;

create or replace function public.revoke_api_key(p_id bigint)
returns void language sql security definer set search_path = public as $$
  update public.api_keys set revoked_at = now() where id = p_id and user_id = auth.uid() and revoked_at is null;
$$;
revoke all on function public.create_api_key(text, text[], boolean) from public, anon;
revoke all on function public.revoke_api_key(bigint) from public, anon;
grant execute on function public.create_api_key(text, text[], boolean) to authenticated;
grant execute on function public.revoke_api_key(bigint) to authenticated;

-- API: check a key and count the call; 600 calls a minute per key
create or replace function public.api_authenticate(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  k public.api_keys;
  n int;
  lim constant int := 600;
  m timestamptz := date_trunc('minute', now());
begin
  select * into k from public.api_keys
   where key_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex') and revoked_at is null;
  if not found then raise exception 'Invalid or revoked API key' using errcode = 'BH401'; end if;
  insert into public.api_usage (key_id, minute, calls) values (k.id, m, 1)
  on conflict (key_id, minute) do update set calls = public.api_usage.calls + 1
  returning calls into n;
  if n = 1 then
    delete from public.api_usage where key_id = k.id and minute < m - interval '1 hour';
    update public.api_keys set last_used_at = now() where id = k.id;
  end if;
  if n > lim then raise exception 'Rate limit reached: % requests a minute per key', lim using errcode = 'BH429'; end if;
  return jsonb_build_object('key_id', k.id, 'user_id', k.user_id, 'name', k.name, 'scopes', k.scopes,
    'third_party', k.third_party, 'limit', lim, 'remaining', lim - n,
    'reset', extract(epoch from m + interval '1 minute')::bigint);
end $$;

create or replace function public.api_me(p_user uuid)
returns jsonb language sql security definer set search_path = public as $$
  select jsonb_build_object('id', id, 'username', username, 'country', country, 'created_at', created_at)
  from public.profiles where id = p_user;
$$;

-- listings: read with a cursor, create in bulk, change in bulk
create or replace function public.api_listings(p_user uuid, p_game text, p_status text, p_since timestamptz, p_limit int, p_after bigint)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  lim int := least(greatest(coalesce(p_limit, 100), 1), 500);
  rows jsonb;
begin
  if coalesce(p_status, 'active') not in ('active', 'removed', 'all') then
    raise exception 'status must be active, removed or all' using errcode = 'BH422';
  end if;
  select coalesce(jsonb_agg(to_jsonb(t) order by t.id), '[]') into rows from (
    select id, game, card_key, card_name, set_code, set_name, number, version, condition, language, foil,
           first_ed, signed, altered, price, quantity, status, created_at, updated_at
    from public.listings
    where seller_id = p_user and id > coalesce(p_after, 0)
      and (p_game is null or game = p_game)
      and (coalesce(p_status, 'active') = 'all' or status = coalesce(p_status, 'active'))
      and (p_since is null or updated_at > p_since)
    order by id limit lim) t;
  return jsonb_build_object('data', rows,
    'next_cursor', case when jsonb_array_length(rows) = lim then rows -> (lim - 1) -> 'id' end);
end $$;

create or replace function public.api_create_listings(p_user uuid, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int := jsonb_array_length(p_items);
  bad int;
  rows jsonb;
begin
  if n < 1 or n > 500 then raise exception 'Send 1 to 500 listings at a time' using errcode = 'BH422'; end if;
  select min(o) into bad from jsonb_array_elements(p_items) with ordinality e(x, o)
   where coalesce(x ->> 'card_key', '') !~ '^[^|]+\|[^|]+\|[^|]*\|[^|]*\|[0-9]+$' or coalesce(x ->> 'card_name', '') = '';
  if bad is not null then
    raise exception 'Listing % needs a card_key from the catalogue (set|number|rarity|version|n) and a card_name', bad using errcode = 'BH422';
  end if;
  with ins as (
    insert into public.listings (seller_id, game, card_key, card_name, set_code, set_name, number, version,
                                 condition, language, foil, first_ed, signed, altered, price, quantity)
    select p_user, r.game, r.card_key, r.card_name, r.set_code, r.set_name, r.number, nullif(r.version, ''),
           coalesce(r.condition, 'NM'), upper(coalesce(r.language, 'EN')), coalesce(r.foil, false),
           coalesce(r.first_ed, false), coalesce(r.signed, false), coalesce(r.altered, false), r.price, r.quantity
    from jsonb_to_recordset(p_items) as r(game text, card_key text, card_name text, set_code text, set_name text,
      number text, version text, condition text, language text, foil boolean, first_ed boolean, signed boolean, altered boolean,
      price numeric, quantity int)
    returning *)
  select jsonb_agg(to_jsonb(ins) - 'seller_id' order by id) into rows from ins;
  return jsonb_build_object('data', rows);
end $$;

create or replace function public.api_update_listings(p_user uuid, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int := jsonb_array_length(p_items);
  found_n int;
  missing bigint;
  rows jsonb;
begin
  if n < 1 or n > 500 then raise exception 'Send 1 to 500 changes at a time' using errcode = 'BH422'; end if;
  if exists (select 1 from jsonb_array_elements(p_items) x where (x ->> 'status') is not null and x ->> 'status' not in ('active', 'removed')) then
    raise exception 'status must be active or removed' using errcode = 'BH422';
  end if;
  select (x ->> 'id')::bigint into missing from jsonb_array_elements(p_items) x
   where not exists (select 1 from public.listings l where l.id = (x ->> 'id')::bigint and l.seller_id = p_user) limit 1;
  if missing is not null or exists (select 1 from jsonb_array_elements(p_items) x where x ->> 'id' is null) then
    raise exception 'Listing % not found', coalesce(missing::text, 'without an id') using errcode = 'BH404';
  end if;
  with ch as (
    select distinct on ((x ->> 'id')::bigint) (x ->> 'id')::bigint as id, (x ->> 'price')::numeric as price,
           (x ->> 'quantity')::int as quantity, x ->> 'status' as status
    from jsonb_array_elements(p_items) with ordinality e(x, o) order by (x ->> 'id')::bigint, o desc),
  up as (
    update public.listings l set price = coalesce(ch.price, l.price), quantity = coalesce(ch.quantity, l.quantity),
                                 status = coalesce(ch.status, l.status)
    from ch where l.id = ch.id and l.seller_id = p_user
    returning l.*)
  select jsonb_agg(to_jsonb(up) - 'seller_id' order by id) into rows from up;
  return jsonb_build_object('data', rows);
end $$;

-- orders: read (as seller or buyer) and change status
create or replace function public.api_orders(p_user uuid, p_role text, p_status text, p_since timestamptz, p_limit int, p_after bigint)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  lim int := least(greatest(coalesce(p_limit, 100), 1), 500);
  role text := coalesce(p_role, 'seller');
  rows jsonb;
begin
  if role not in ('seller', 'buyer') then raise exception 'role must be seller or buyer' using errcode = 'BH422'; end if;
  select coalesce(jsonb_agg(to_jsonb(t) order by t.id), '[]') into rows from (
    select o.id, o.status, o.game, o.card_key, o.card_name, o.set_code, o.set_name, o.number, o.version,
           o.condition, o.language, o.foil, o.unit_price, o.quantity, o.total, o.listing_id,
           case when role = 'seller' then b.username else s.username end as counterparty,
           o.created_at, o.updated_at
    from public.orders o join public.profiles b on b.id = o.buyer_id join public.profiles s on s.id = o.seller_id
    where (case when role = 'seller' then o.seller_id else o.buyer_id end) = p_user
      and o.id > coalesce(p_after, 0)
      and (p_status is null or o.status = p_status)
      and (p_since is null or o.updated_at > p_since)
    order by o.id limit lim) t;
  return jsonb_build_object('data', rows,
    'next_cursor', case when jsonb_array_length(rows) = lim then rows -> (lim - 1) -> 'id' end);
end $$;

create or replace function public.api_set_order_status(p_user uuid, p_order bigint, p_status text)
returns jsonb language sql security definer set search_path = public as $$
  select to_jsonb(public._order_status(p_user, p_order, p_status)) - 'buyer_id' - 'seller_id';
$$;

revoke all on function public.api_authenticate(text) from public, anon, authenticated;
revoke all on function public.api_me(uuid) from public, anon, authenticated;
revoke all on function public.api_listings(uuid, text, text, timestamptz, int, bigint) from public, anon, authenticated;
revoke all on function public.api_create_listings(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.api_update_listings(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.api_orders(uuid, text, text, timestamptz, int, bigint) from public, anon, authenticated;
revoke all on function public.api_set_order_status(uuid, bigint, text) from public, anon, authenticated;

-- =====================================================================
-- Seller ratings: the buyer of a received order rates the seller once (and may change it)
-- =====================================================================
create table if not exists public.reviews (
  order_id bigint primary key references public.orders (id) on delete cascade,
  seller_id uuid not null references public.profiles (id) on delete cascade,
  buyer_id uuid not null references public.profiles (id) on delete cascade,
  stars int not null check (stars between 1 and 5),
  comment text check (comment is null or length(comment) <= 500),
  card_name text,
  created_at timestamptz not null default now()
);
alter table public.reviews add column if not exists card_name text;
create index if not exists reviews_seller on public.reviews (seller_id, created_at desc);
alter table public.reviews enable row level security;
drop policy if exists "reviews are public" on public.reviews;
create policy "reviews are public" on public.reviews for select using (true);
revoke insert, update, delete on public.reviews from anon, authenticated;

create or replace function public.leave_review(p_order bigint, p_stars int, p_comment text)
returns public.reviews language plpgsql security definer set search_path = public as $$
declare
  o public.orders;
  r public.reviews;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into o from public.orders where id = p_order;
  if not found or o.buyer_id <> auth.uid() then raise exception 'Order not found'; end if;
  if o.status <> 'received' then raise exception 'Rate the seller once the cards have arrived'; end if;
  if p_stars is null or p_stars not between 1 and 5 then raise exception 'Give 1 to 5 stars'; end if;
  insert into public.reviews (order_id, seller_id, buyer_id, stars, comment, card_name)
  values (o.id, o.seller_id, o.buyer_id, p_stars, nullif(trim(left(p_comment, 500)), ''), o.card_name)
  on conflict (order_id) do update set stars = excluded.stars, comment = excluded.comment, created_at = now()
  returning * into r;
  return r;
end $$;

-- average stars, number of ratings and completed sales for a list of sellers (public)
-- and, for the "Ships fast" badge, parcels shipped in the last 180 days and the median days from order to shipping
drop function if exists public.seller_stats(uuid[]);
create or replace function public.seller_stats(p_ids uuid[])
returns table (seller_id uuid, rating numeric, ratings int, sales int, shipped int, ship_days numeric)
language sql stable security definer set search_path = public as $$
  select p.id,
         (select round(avg(stars), 1) from public.reviews r where r.seller_id = p.id),
         (select count(*)::int from public.reviews r where r.seller_id = p.id),
         (select count(*)::int from public.orders o where o.seller_id = p.id and o.status = 'received'),
         s.n, s.days
  from public.profiles p
  left join lateral (
    select count(*)::int as n, round((percentile_cont(0.5) within group (order by d))::numeric, 1) as days
    from (select min(extract(epoch from (o.shipped_at - o.created_at)) / 86400) as d
          from public.orders o where o.seller_id = p.id and o.shipped_at is not null and o.created_at > now() - interval '180 days'
          group by coalesce(o.ship_group::text, o.id::text)) x
  ) s on true
  where p.id = any (p_ids[1:200]);
$$;
revoke all on function public.leave_review(bigint, int, text) from public, anon;
grant execute on function public.leave_review(bigint, int, text) to authenticated;
grant execute on function public.seller_stats(uuid[]) to anon, authenticated;

-- =====================================================================
-- Notifications: wishlist matches and order updates, shown under the bell
-- =====================================================================
create table if not exists public.notifications (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null,
  ref bigint,
  title text not null,
  body text,
  link text,
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index if not exists notifications_user on public.notifications (user_id, created_at desc);
alter table public.notifications enable row level security;
drop policy if exists "own notifications" on public.notifications;
create policy "own notifications" on public.notifications for select to authenticated using (user_id = auth.uid());
drop policy if exists "mark own read" on public.notifications;
create policy "mark own read" on public.notifications for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "delete own notifications" on public.notifications;
create policy "delete own notifications" on public.notifications for delete to authenticated using (user_id = auth.uid());
revoke insert, update, delete on public.notifications from anon, authenticated;
grant update (read_at) on public.notifications to authenticated;
grant delete on public.notifications to authenticated;

-- a listing goes on sale, gets cheaper, or comes back in stock: tell everyone who wants it at that price (once a day per listing)
create or replace function public.notify_wishlist() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status <> 'active' or new.quantity < 1 or public.seller_away(new.seller_id) then return new; end if;
  if tg_op = 'UPDATE' and not (new.price < old.price or old.quantity < 1 or old.status <> 'active') then return new; end if;
  insert into public.notifications (user_id, kind, ref, title, body, link)
  select w.user_id, 'wish', new.id, new.card_name || ' is for sale',
         format('%s× %s %s at €%s', new.quantity, new.condition, new.language, to_char(new.price, 'FM999990.00'))
           || coalesce(' · ' || new.set_name, ''),
         'card:' || new.game || '|' || new.card_key
  from public.wishlist w
  where w.game = new.game and w.card_key = new.card_key and w.user_id <> new.seller_id
    and (w.max_price is null or new.price <= w.max_price)
    and not exists (select 1 from public.notifications n where n.user_id = w.user_id and n.kind = 'wish'
                    and n.ref = new.id and n.created_at > now() - interval '1 day');
  return new;
end $$;
drop trigger if exists listings_notify on public.listings;
create trigger listings_notify after insert or update of price, quantity, status on public.listings
  for each row execute function public.notify_wishlist();

-- order news for the other side
create or replace function public.notify_order() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  who uuid;
  t text;
  l text;
begin
  if tg_op = 'UPDATE' and new.status = old.status then return new; end if;
  if new.status = 'placed' then who := new.seller_id; t := 'New order: ' || new.quantity || '× ' || new.card_name; l := 'orders';
  elsif new.status = 'shipped' then who := new.buyer_id; t := case when new.pickup then 'Ready for pickup: ' else 'On its way: ' end || new.quantity || '× ' || new.card_name; l := 'account/purchases';
  elsif new.status = 'received' then who := new.seller_id; t := 'Delivered: ' || new.quantity || '× ' || new.card_name; l := 'orders';
  elsif new.status = 'cancelled' and tg_op = 'UPDATE' and old.status <> 'awaiting_payment' then
    who := case when coalesce(nullif(current_setting('bh.actor', true), '')::uuid, auth.uid()) = new.seller_id
                then new.buyer_id else new.seller_id end;
    t := 'Cancelled: ' || new.quantity || '× ' || new.card_name;
    l := case when who = new.buyer_id then 'account/purchases' else 'orders' end;
  else return new;
  end if;
  insert into public.notifications (user_id, kind, ref, title, body, link)
  values (who, 'order', new.id, t, format('Order #%s · €%s', new.id, to_char(new.total, 'FM999990.00'))
    || case when new.status = 'shipped' and new.tracking_number is not null then ' · Tracking ' || new.tracking_number else '' end, l);
  return new;
end $$;
drop trigger if exists orders_notify on public.orders;
create trigger orders_notify after insert or update of status on public.orders
  for each row execute function public.notify_order();

-- =====================================================================
-- Card payments with Stripe Connect (separate charges and transfers)
-- The buyer pays Binderhub at checkout; the money is held until the buyer confirms the cards arrived
-- (or 14 days after shipping), then the seller's share is transferred. Cancelling a paid order refunds it.
-- The Edge Function in supabase/functions/pay talks to Stripe and calls the pay_* functions below.
-- =====================================================================
alter table public.payments enable row level security;
alter table public.payment_jobs enable row level security;
alter table public.app_settings enable row level security;
drop policy if exists "own payments" on public.payments;
create policy "own payments" on public.payments for select to authenticated using (buyer_id = auth.uid());
drop policy if exists "settings are public" on public.app_settings;
create policy "settings are public" on public.app_settings for select using (true);
revoke all on public.payments from anon, authenticated;
grant select (id, status, amount, checkout_url, expires_at, created_at, paid_at) on public.payments to authenticated;
revoke all on public.payment_jobs from anon, authenticated;
revoke insert, update, delete on public.app_settings from anon, authenticated;
-- a seller's Stripe account id stays private: only the payments service reads it
alter table public.seller_accounts enable row level security;
revoke all on public.seller_accounts from anon, authenticated;

-- reserve the cards and open a payment: orders wait for payment, stock is held until the checkout expires
create or replace function public.pay_reserve(p_user uuid, p_items jsonb, p_fee_percent numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  pay public.payments;
  r jsonb;
begin
  if p_user is null then raise exception 'Sign in first' using errcode = 'BH401'; end if;
  insert into public.payments (buyer_id, amount) values (p_user, 0) returning * into pay;
  r := public._reserve(p_user, p_items, 'awaiting_payment', p_fee_percent, pay.id);
  update public.payments set amount = (r ->> 'amount')::numeric where id = pay.id;
  return jsonb_build_object('payment_id', pay.id, 'amount_cents', round((r ->> 'amount')::numeric * 100)::int, 'lines', r -> 'lines');
end $$;

create or replace function public.pay_attach_session(p_payment bigint, p_session text, p_url text, p_expires timestamptz)
returns void language sql security definer set search_path = public as $$
  update public.payments set stripe_session = p_session, checkout_url = p_url, expires_at = p_expires where id = p_payment;
$$;

-- checkout finished: the orders become real orders, the money is held
create or replace function public.pay_completed(p_session text, p_intent text, p_charge text)
returns int language plpgsql security definer set search_path = public as $$
declare
  pay public.payments;
  n int;
begin
  select * into pay from public.payments where stripe_session = p_session for update;
  if not found then raise exception 'Unknown checkout session' using errcode = 'BH404'; end if;
  if pay.status = 'paid' then return 0; end if;
  update public.payments set status = 'paid', paid_at = now(), payment_intent = p_intent, charge = p_charge where id = pay.id;
  update public.orders set status = 'placed', payout = 'held' where payment_id = pay.id and status = 'awaiting_payment';
  get diagnostics n = row_count;
  -- paid after the stock was already released (it should not happen: sessions expire first); refund those
  insert into public.payment_jobs (kind, order_id)
  select 'refund', id from public.orders where payment_id = pay.id and status = 'cancelled' and payout = 'none';
  update public.orders set payout = 'refunding' where payment_id = pay.id and status = 'cancelled' and payout = 'none';
  return n;
end $$;

-- checkout expired or abandoned: release the cards
create or replace function public.pay_expired(p_session text)
returns int language plpgsql security definer set search_path = public as $$
declare
  pay public.payments;
  n int;
begin
  select * into pay from public.payments where stripe_session = p_session for update;
  if not found or pay.status <> 'open' then return 0; end if;
  update public.payments set status = 'expired' where id = pay.id;
  -- an accepted price offer used in this checkout can be used again
  update public.offers b set status = 'accepted'
    from public.orders o where o.payment_id = pay.id and o.status = 'awaiting_payment' and b.id = o.offer_id and b.status = 'used';
  update public.listings l set quantity = l.quantity + o.quantity
    from public.orders o where o.payment_id = pay.id and o.status = 'awaiting_payment' and l.id = o.listing_id;
  update public.orders set status = 'cancelled' where payment_id = pay.id and status = 'awaiting_payment';
  get diagnostics n = row_count;
  return n;
end $$;

-- sellers: the Stripe account behind their payouts
create or replace function public.pay_account(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('stripe_account', a.stripe_account, 'payouts_enabled', p.payouts_enabled, 'country', p.country)
  from public.profiles p left join public.seller_accounts a on a.user_id = p.id where p.id = p_user;
$$;
create or replace function public.pay_set_account(p_user uuid, p_account text, p_enabled boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_account is not null then
    insert into public.seller_accounts (user_id, stripe_account) values (p_user, p_account)
    on conflict (user_id) do update set stripe_account = excluded.stripe_account;
  end if;
  if p_enabled is not null then update public.profiles set payouts_enabled = p_enabled where id = p_user; end if;
end $$;
create or replace function public.pay_account_updated(p_account text, p_enabled boolean)
returns void language sql security definer set search_path = public as $$
  update public.profiles set payouts_enabled = p_enabled
  where id = (select user_id from public.seller_accounts where stripe_account = p_account);
$$;

-- transfers and refunds: claim a batch, then report each result
create or replace function public.pay_jobs_claim(p_limit int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  rows jsonb;
begin
  with c as (
    select j.id from public.payment_jobs j
    where j.state = 'pending' or (j.state = 'running' and j.claimed_at < now() - interval '5 minutes')
    order by j.id limit least(greatest(coalesce(p_limit, 20), 1), 100) for update skip locked),
  up as (
    update public.payment_jobs j set state = 'running', claimed_at = now(), tries = tries + 1 from c where j.id = c.id returning j.*)
  select coalesce(jsonb_agg(jsonb_build_object('id', up.id, 'kind', up.kind, 'order_id', o.id, 'payment_id', o.payment_id,
           'amount_cents', round(case when up.kind = 'refund' then coalesce(up.amount, o.total + o.shipping - o.refunded)
             -- the seller's share: what is left after refunds, less the fee on the cards still paid for
             else greatest(o.total + o.shipping - o.refunded - o.fee * greatest(o.total - o.refunded, 0) / nullif(o.total, 0), 0) end * 100)::int,
           'destination', s.stripe_account, 'payment_intent', p.payment_intent, 'charge', p.charge)), '[]')
    into rows
  from up join public.orders o on o.id = up.order_id join public.payments p on p.id = o.payment_id
       left join public.seller_accounts s on s.user_id = o.seller_id;
  return rows;
end $$;
create or replace function public.pay_job_done(p_job bigint, p_ok boolean, p_stripe_id text, p_error text)
returns void language plpgsql security definer set search_path = public as $$
declare
  j public.payment_jobs;
begin
  update public.payment_jobs set state = case when p_ok then 'done' when tries >= 5 then 'failed' else 'pending' end,
    stripe_id = p_stripe_id, error = p_error, done_at = case when p_ok then now() end
  where id = p_job returning * into j;
  if p_ok then
    -- a partial refund (a problem settled for part of the price) leaves the rest held for the seller
    update public.orders set payout = case when j.kind = 'transfer' then 'transferred' when payout = 'refunding' then 'refunded' else payout end
    where id = j.order_id;
  elsif j.state = 'failed' then
    update public.orders set payout = 'failed' where id = j.order_id;
  end if;
end $$;

-- orders shipped 14 days ago and never confirmed count as received (run daily with pg_cron)
create or replace function public.auto_receive_orders()
returns int language plpgsql security definer set search_path = public as $$
declare
  o record;
  n int := 0;
begin
  -- not while the buyer has reported a problem with the parcel that is not settled yet
  for o in select x.id, x.buyer_id from public.orders x where x.status = 'shipped'
             and x.updated_at < now() - case when x.pickup then interval '30 days' else interval '14 days' end
             and not exists (select 1 from public.order_problems p where p.status in ('open', 'declined', 'escalated')
                               and (p.order_id = x.id or p.ship_group = x.ship_group)) loop
    perform public._order_status(o.buyer_id, o.id, 'received');
    n := n + 1;
  end loop;
  return n;
end $$;

revoke all on function public.pay_reserve(uuid, jsonb, numeric) from public, anon, authenticated;
revoke all on function public.pay_attach_session(bigint, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.pay_completed(text, text, text) from public, anon, authenticated;
revoke all on function public.pay_expired(text) from public, anon, authenticated;
revoke all on function public.pay_account(uuid) from public, anon, authenticated;
revoke all on function public.pay_set_account(uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.pay_account_updated(text, boolean) from public, anon, authenticated;
revoke all on function public.pay_jobs_claim(int) from public, anon, authenticated;
revoke all on function public.pay_job_done(bigint, boolean, text, text) from public, anon, authenticated;
revoke all on function public.auto_receive_orders() from public, anon, authenticated;
revoke all on function public.notify_wishlist() from public, anon, authenticated;
revoke all on function public.notify_order() from public, anon, authenticated;

-- =====================================================================
-- Cart and "buy a whole deck": all offers for a list of card names, cheapest first (public, like the listings)
-- =====================================================================
create index if not exists listings_name on public.listings (game, card_name) where status = 'active';
create or replace function public.offers_for_names(p_game text, p_names text[])
returns table (id bigint, seller_id uuid, game text, card_key text, card_name text, set_code text, set_name text,
  number text, version text, condition text, language text, foil boolean, price numeric, quantity int,
  seller_username text, seller_country text)
language sql stable set search_path = public as $$
  select l.id, l.seller_id, l.game, l.card_key, l.card_name, l.set_code, l.set_name, l.number, l.version, l.condition,
         l.language, l.foil, l.price, l.quantity, p.username, p.country
  from public.listings l join public.profiles p on p.id = l.seller_id
  where l.game = p_game and l.card_name = any (p_names[1:300]) and l.status = 'active' and l.quantity > 0
  order by l.price, l.id
  limit 5000;
$$;
grant execute on function public.offers_for_names(text, text[]) to anon, authenticated;

-- =====================================================================
-- Shipping: postage per seller, from postal presets (shipping_data) and each seller's own settings
-- The rules match js/shipping.js exactly; tools/shipcheck.mjs compares the two on random baskets.
-- One parcel per seller per checkout: its postage is stored on the first order of that seller's group.
-- =====================================================================
alter table public.shipping_data enable row level security;
drop policy if exists "shipping presets are public" on public.shipping_data;
create policy "shipping presets are public" on public.shipping_data for select using (true);
revoke insert, update, delete, truncate on public.shipping_data from anon, authenticated;

-- a seller's shipping settings, as the website saves them (see clean() in js/shipping.js)
create or replace function public.ship_settings_ok(s jsonb)
returns boolean language sql immutable set search_path = public as $$
  select s is null or (
    jsonb_typeof(s) = 'object'
    and (select bool_and(k in ('untracked_max', 'free_over', 'handling', 'off', 'custom')) from jsonb_object_keys(s) k) is not false
    and (s -> 'untracked_max' is null or jsonb_typeof(s -> 'untracked_max') = 'null'
         or (jsonb_typeof(s -> 'untracked_max') = 'number' and (s ->> 'untracked_max')::numeric between 0 and 100000))
    and (s -> 'free_over' is null or jsonb_typeof(s -> 'free_over') = 'null'
         or (jsonb_typeof(s -> 'free_over') = 'number' and (s ->> 'free_over')::numeric between 1 and 100000))
    and (s -> 'handling' is null or (jsonb_typeof(s -> 'handling') = 'number' and (s ->> 'handling')::numeric between 0 and 50))
    and (s -> 'off' is null or (jsonb_typeof(s -> 'off') = 'array' and jsonb_array_length(s -> 'off') <= 60
         and not exists (select 1 from jsonb_array_elements(s -> 'off') x
                         where jsonb_typeof(x) <> 'string' or x #>> '{}' !~ '^[a-z0-9_]{1,40}$')))
    and (s -> 'custom' is null or (jsonb_typeof(s -> 'custom') = 'array' and jsonb_array_length(s -> 'custom') <= 10
         and not exists (
           select 1 from jsonb_array_elements(s -> 'custom') c
           where jsonb_typeof(c) <> 'object'
              or jsonb_typeof(c -> 'name') is distinct from 'string' or length(c ->> 'name') not between 1 and 60
              or jsonb_typeof(c -> 'zones') is distinct from 'array' or jsonb_array_length(c -> 'zones') not between 1 and 40
              or exists (select 1 from jsonb_array_elements(c -> 'zones') z
                         where jsonb_typeof(z) <> 'string' or (z #>> '{}' !~ '^[A-Z]{2}$' and z #>> '{}' not in ('domestic', 'eu', 'europe', 'world')))
              or jsonb_typeof(c -> 'max_cards') is distinct from 'number' or (c ->> 'max_cards')::numeric <> trunc((c ->> 'max_cards')::numeric)
              or (c ->> 'max_cards')::numeric not between 1 and 10000
              or jsonb_typeof(c -> 'price') is distinct from 'number' or (c ->> 'price')::numeric not between 0 and 500
              or (c -> 'tracked' is not null and jsonb_typeof(c -> 'tracked') <> 'boolean'))))
    and length(s::text) <= 8000)
$$;
alter table public.profiles drop constraint if exists profiles_shipping_ok;
alter table public.profiles add constraint profiles_shipping_ok check (public.ship_settings_ok(shipping));

-- the quote itself, from the presets d, the seller's country and settings, and the basket.
-- Parcels worth more than the site's limit (untracked_max_default, €25) go tracked; a seller can only set a lower limit.
-- p_tracked: the buyer asked for tracked postage. 'warn' = 'untracked' when tracked was needed but the seller has none.
drop function if exists public._ship_quote(jsonb, text, jsonb, text, int, numeric);
create or replace function public._ship_quote(d jsonb, p_from text, s jsonb, p_to text, p_cards int, p_value numeric, p_tracked boolean default false)
returns jsonb language plpgsql immutable set search_path = public as $$
declare
  n int := greatest(1, coalesce(p_cards, 1));
  band jsonb;
  grams numeric;
  mm numeric;
  zone text;
  preset jsonb;
  fx numeric;
  m jsonb;
  best numeric;
  cands jsonb := '[]';
  lim numeric;
  pick jsonb;
  warn text;
  free boolean;
  handling numeric;
begin
  if coalesce(p_to, '') = '' then return jsonb_build_object('error', 'Choose the country to ship to'); end if;
  if coalesce(p_from, '') = '' then return jsonb_build_object('error', 'This seller has not set their country yet'); end if;
  select b into band from jsonb_array_elements(d -> 'packaging' -> 'bands') b
  where n <= (b ->> 0)::int order by (b ->> 0)::int limit 1;
  if band is null then return jsonb_build_object('error', 'Too many cards for one parcel: ask the seller'); end if;
  grams := (band ->> 1)::numeric + (d -> 'packaging' ->> 'per_card_g')::numeric * n;
  mm := (band ->> 2)::numeric;
  s := coalesce(s, '{}');
  zone := case when p_from = p_to then 'domestic'
               when d -> 'eu' ? p_from and d -> 'eu' ? p_to then 'eu'
               when d -> 'eu' ? p_to or d -> 'europe' ? p_to then 'europe'
               else 'world' end;
  preset := d -> 'countries' -> p_from;
  if preset is not null then
    fx := case when preset ->> 'currency' = 'EUR' then 1 else (d -> 'fx' ->> (preset ->> 'currency'))::numeric end;
  end if;
  if preset is not null and fx is not null then
    for m in select x from jsonb_array_elements(preset -> 'methods') x loop
      continue when coalesce(s -> 'off', '[]') ? (m ->> 'id');
      continue when not (m -> 'zones' ? zone or m -> 'zones' ? p_to) or coalesce(m -> 'except', '[]') ? p_to;
      continue when mm < coalesce((m ->> 'min_mm')::numeric, 0);
      select min((st ->> 2)::numeric) into best from jsonb_array_elements(m -> 'steps') st
      where grams <= (st ->> 0)::numeric and mm <= (st ->> 1)::numeric;
      continue when best is null;
      cands := cands || jsonb_build_object('method', m ->> 'id', 'name', m ->> 'name',
        'tracked', coalesce((m ->> 'tracked')::boolean, false), 'cents', round(round(best * 100) * fx));
    end loop;
  end if;
  cands := cands || coalesce((
    select jsonb_agg(jsonb_build_object('method', 'c' || i, 'name', c ->> 'name',
             'tracked', coalesce((c ->> 'tracked')::boolean, false), 'cents', round((c ->> 'price')::numeric * 100)))
    from jsonb_array_elements(coalesce(s -> 'custom', '[]')) with ordinality as t(c, i)
    where n <= (c ->> 'max_cards')::numeric and (c -> 'zones' ? zone or c -> 'zones' ? p_to)), '[]');
  if jsonb_array_length(cands) = 0 then return jsonb_build_object('error', 'This seller does not ship there yet'); end if;
  lim := least(coalesce((s ->> 'untracked_max')::numeric, (d ->> 'untracked_max_default')::numeric), (d ->> 'untracked_max_default')::numeric);
  if (p_value > lim or coalesce(p_tracked, false)) and exists (select 1 from jsonb_array_elements(cands) c where (c ->> 'tracked')::boolean) then
    select c into pick from jsonb_array_elements(cands) c where (c ->> 'tracked')::boolean
    order by (c ->> 'cents')::numeric, c ->> 'method' collate "C" limit 1;
  else
    if p_value > lim or coalesce(p_tracked, false) then warn := 'untracked'; end if;
    select c into pick from jsonb_array_elements(cands) c
    order by (c ->> 'cents')::numeric, (c ->> 'tracked')::boolean desc, c ->> 'method' collate "C" limit 1;
  end if;
  free := (s ->> 'free_over') is not null and p_value >= (s ->> 'free_over')::numeric;
  handling := coalesce((s ->> 'handling')::numeric, 0);
  return jsonb_build_object(
    'cost', case when free then 0 else round(((pick ->> 'cents')::numeric + round(handling * 100)) / 100, 2) end,
    'method', pick ->> 'method', 'name', pick ->> 'name', 'tracked', (pick ->> 'tracked')::boolean,
    'zone', zone, 'grams', grams, 'mm', mm, 'free', free, 'warn', warn, 'limit', lim, 'need', p_value > lim,
    'can_track', exists (select 1 from jsonb_array_elements(cands) c where (c ->> 'tracked')::boolean));
end $$;

-- postage for a seller's parcel to a country (anyone may ask: it is what the cart shows)
drop function if exists public.ship_quote(uuid, text, int, numeric);
create or replace function public.ship_quote(p_seller uuid, p_to text, p_cards int, p_value numeric, p_tracked boolean default false)
returns jsonb language sql stable security definer set search_path = public as $$
  select public._ship_quote((select data from public.shipping_data where id), p.country_code, p.shipping, p_to, p_cards, p_value, p_tracked)
  from public.profiles p where p.id = p_seller;
$$;

-- price offers (the table; its rules are under "Price offers" at the end)
create table if not exists public.offers (
  id bigint generated always as identity primary key,
  listing_id bigint not null references public.listings (id) on delete cascade,
  buyer_id uuid not null references public.profiles (id) on delete cascade,
  seller_id uuid not null references public.profiles (id) on delete cascade,
  game text not null,
  card_key text not null,
  card_name text not null,
  quantity int not null check (quantity between 1 and 9999),
  price numeric(10, 2) not null check (price >= 0.02 and price <= 100000),
  asking numeric(10, 2) not null,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'withdrawn', 'used')),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  expires_at timestamptz not null default now() + interval '3 days'
);
alter table public.orders add column if not exists offer_id bigint references public.offers (id) on delete set null;

-- take the cards and open one order per listing, grouped per seller, with that seller's postage on the group's first order.
-- p_status is 'placed' (pay the seller directly) or 'awaiting_payment' (card checkout, p_payment is the payment).
create or replace function public._reserve(p_user uuid, p_items jsonb, p_status text, p_fee_percent numeric, p_payment bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  dest text;
  it jsonb;
  l public.listings;
  q int;
  o public.orders;
  g record;
  groups jsonb := '{}';
  grp uuid;
  quote jsonb;
  ids jsonb := '[]';
  lines jsonb := '[]';
  amount numeric := 0;
  postage numeric := 0;
  d jsonb;
  unit numeric;
  bid public.offers;
  addr jsonb;
  trk jsonb := '{}';
  unok jsonb := '{}';
  joined jsonb := '[]';
  first_new bigint;
  paid numeric;
  cost numeric;
  was_tracked boolean;
  pk jsonb := '{}';
begin
  if p_user is null then raise exception 'Sign in first' using errcode = 'BH401'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 100 then
    raise exception 'Send 1 to 100 items' using errcode = 'BH422';
  end if;
  select country_code into dest from public.profiles where id = p_user;
  if dest is null then
    raise exception 'Choose the country you live in (Account → Profile) so sellers can quote postage' using errcode = 'BH422';
  end if;
  -- the buyer's postal address goes on every order, so the seller can send the parcel (see "Postal addresses")
  select jsonb_strip_nulls(jsonb_build_object('name', a.name, 'line1', a.line1, 'line2', a.line2, 'postcode', a.postcode,
           'city', a.city, 'country', dest)) into addr from public.addresses a where a.user_id = p_user;
  if addr is null then
    raise exception 'Add your postal address (Account → Settings) so sellers can send your cards' using errcode = 'BH422';
  end if;
  select data into d from public.shipping_data where id;
  if d is null then raise exception 'Shipping is not set up yet (run supabase/shipping_data.sql)' using errcode = 'BH409'; end if;
  -- lock listings in id order so two carts never wait on each other
  for it in select x from jsonb_array_elements(p_items) x
            order by case when jsonb_typeof(x -> 'listing_id') = 'number' then (x ->> 'listing_id')::numeric end loop
    if jsonb_typeof(it -> 'listing_id') is distinct from 'number' or jsonb_typeof(it -> 'qty') is distinct from 'number' then
      raise exception 'Each item needs a listing_id and a qty' using errcode = 'BH422';
    end if;
    q := (it ->> 'qty')::int;
    if q is null or q < 1 then raise exception 'Quantity must be 1 or more' using errcode = 'BH422'; end if;
    select * into l from public.listings where id = (it ->> 'listing_id')::bigint for update;
    if not found or l.status <> 'active' then raise exception 'A listing is no longer for sale' using errcode = 'BH409'; end if;
    if l.seller_id = p_user then raise exception 'You cannot buy your own listing' using errcode = 'BH422'; end if;
    if public.seller_away(l.seller_id) then raise exception 'The seller of % is on holiday', l.card_name using errcode = 'BH409'; end if;
    if exists (select 1 from public.blocks b where b.blocker_id = l.seller_id and b.blocked_id = p_user) then
      raise exception 'The seller of % does not sell to you', l.card_name using errcode = 'BH409';
    end if;
    if l.quantity < q then raise exception 'Only % left of %', l.quantity, l.card_name using errcode = 'BH409'; end if;
    if p_status = 'awaiting_payment' and not (select payouts_enabled from public.profiles where id = l.seller_id) then
      raise exception 'The seller of % has not set up payouts yet', l.card_name using errcode = 'BH409';
    end if;
    -- an accepted price offer: its price, for exactly its quantity, once
    unit := l.price; bid := null;
    if jsonb_typeof(it -> 'offer_id') = 'number' then
      select * into bid from public.offers where id = (it ->> 'offer_id')::bigint for update;
      if not found or bid.buyer_id <> p_user or bid.listing_id <> l.id or bid.status <> 'accepted' or bid.expires_at < now() then
        raise exception 'Your accepted offer for % has expired or was used', l.card_name using errcode = 'BH409';
      end if;
      if q <> bid.quantity then raise exception 'Your offer for % is for % cards', l.card_name, bid.quantity using errcode = 'BH422'; end if;
      unit := bid.price;
      update public.offers set status = 'used', decided_at = coalesce(decided_at, now()) where id = bid.id;
    end if;
    -- the buyer's choices for this seller's parcel: tracked postage, or untracked at their own risk
    if (it ->> 'tracked')::boolean is true then trk := trk || jsonb_build_object(l.seller_id::text, true); end if;
    if (it ->> 'untracked_ok')::boolean is true then unok := unok || jsonb_build_object(l.seller_id::text, true); end if;
    -- pick up at the seller's store: professional sellers who offer it
    if (it ->> 'pickup')::boolean is true then
      if not exists (select 1 from public.profiles p where p.id = l.seller_id and p.pickup and p.pro) then
        raise exception 'The seller of % does not offer pickup', l.card_name using errcode = 'BH409';
      end if;
      pk := pk || jsonb_build_object(l.seller_id::text, true);
    end if;
    grp := (groups ->> l.seller_id::text)::uuid;
    if grp is null then
      -- a parcel from this seller that is not sent yet: the new cards go in the same box (see "Add to an open parcel")
      select o2.ship_group into grp from public.orders o2
      where o2.buyer_id = p_user and o2.seller_id = l.seller_id and o2.ship_to = dest and o2.status = 'placed'
        and o2.ship_group is not null and o2.created_at > now() - interval '14 days'
        and o2.pickup = coalesce((pk ->> l.seller_id::text)::boolean, false)
        and not exists (select 1 from public.orders o3 where o3.ship_group = o2.ship_group and o3.status not in ('placed', 'cancelled'))
      order by o2.created_at desc limit 1;
      if grp is not null then joined := joined || to_jsonb(l.seller_id::text); end if;
      grp := coalesce(grp, gen_random_uuid());
      groups := groups || jsonb_build_object(l.seller_id::text, grp);
    end if;
    update public.listings set quantity = quantity - q where id = l.id;
    insert into public.orders (buyer_id, seller_id, listing_id, game, card_key, card_name, set_code, set_name, number, version,
      condition, language, foil, unit_price, quantity, total, status, payment_id, fee, ship_group, ship_to, offer_id,
      ship_address, first_ed, signed, altered, lot, lot_cards, pickup)
    values (p_user, l.seller_id, l.id, l.game, l.card_key, l.card_name, l.set_code, l.set_name, l.number, l.version,
      l.condition, l.language, l.foil, unit, q, unit * q, p_status, p_payment,
      round(unit * q * greatest(coalesce(p_fee_percent, 0), 0) / 100, 2), grp, dest, bid.id,
      addr, l.first_ed, l.signed, l.altered, l.lot, l.lot_cards, coalesce((pk ->> l.seller_id::text)::boolean, false))
    returning * into o;
    ids := ids || to_jsonb(o.id);
    amount := amount + o.total;
    lines := lines || jsonb_build_object('order_id', o.id, 'name', o.card_name,
      'description', concat_ws(' · ', case when o.lot then 'Lot of ' || o.lot_cards || ' cards' end, o.set_name, o.number, o.condition, o.language, case when o.foil then 'Foil' end),
      'qty', q, 'unit_cents', round(o.unit_price * 100)::int);
  end loop;
  -- one parcel per seller: postage for the whole box, less what was already paid for it when cards were added to an open parcel
  for g in select o2.seller_id, o2.ship_group, sum(o2.quantity * coalesce(o2.lot_cards, 1))::int as cards, sum(o2.total) as value,
                  bool_or(o2.pickup) as pickup,
                  p.username, p.country_code, p.shipping
           from public.orders o2 join public.profiles p on p.id = o2.seller_id
           where o2.ship_group in (select (v #>> '{}')::uuid from jsonb_each(groups) e(k, v)) and o2.status <> 'cancelled'
           group by o2.seller_id, o2.ship_group, p.username, p.country_code, p.shipping order by min(o2.id) loop
    select min(o2.id) into first_new from public.orders o2
    where o2.ship_group = g.ship_group and o2.id in (select (x #>> '{}')::bigint from jsonb_array_elements(ids) x);
    select coalesce(sum(o2.shipping), 0), coalesce(bool_or(o2.ship_tracked), false) into paid, was_tracked from public.orders o2
    where o2.ship_group = g.ship_group and o2.status <> 'cancelled' and o2.id < first_new;
    if g.pickup then
      update public.orders set ship_method = 'Pickup at the store', ship_tracked = false where ship_group = g.ship_group and status <> 'cancelled';
      continue;
    end if;
    quote := public._ship_quote(d, g.country_code, g.shipping, dest, g.cards, g.value,
                                coalesce((trk ->> g.seller_id::text)::boolean, false) or was_tracked);
    if quote ? 'error' then
      raise exception '%: %', g.username, quote ->> 'error' using errcode = 'BH409';
    end if;
    if quote ->> 'warn' = 'untracked' and (quote ->> 'need')::boolean and not coalesce((unok ->> g.seller_id::text)::boolean, false) then
      raise exception '%: parcels worth more than €% go tracked, and this seller has no tracked postage to your country. Choose "Send untracked" to take the risk', g.username, to_char((quote ->> 'limit')::numeric, 'FM999990') using errcode = 'BH409';
    end if;
    cost := greatest((quote ->> 'cost')::numeric - paid, 0);
    update public.orders set shipping = cost where id = first_new;
    update public.orders set ship_method = quote ->> 'name', ship_tracked = (quote ->> 'tracked')::boolean,
      ship_untracked_ok = ship_untracked_ok or (quote ->> 'warn' = 'untracked' and (quote ->> 'need')::boolean)
    where ship_group = g.ship_group and status <> 'cancelled';
    postage := postage + cost;
    if cost > 0 then
      lines := lines || jsonb_build_object('order_id', first_new, 'name', case when paid > 0 or joined ? g.seller_id::text then 'Extra postage from ' else 'Postage from ' end || g.username,
        'description', concat_ws(' · ', quote ->> 'name', case when (quote ->> 'tracked')::boolean then 'tracked' end),
        'qty', 1, 'unit_cents', round(cost * 100)::int);
    end if;
  end loop;
  return jsonb_build_object('order_ids', ids, 'lines', lines, 'shipping', postage, 'amount', amount + postage,
    'joined', (select coalesce(jsonb_agg(p.username), '[]') from public.profiles p where joined ? p.id::text));
end $$;

-- buy a whole cart at once (marketplaces without card payments): all or nothing
create or replace function public.buy_cart(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Sign in to buy'; end if;
  if not public.aal_ok() then raise exception 'Enter the code from your authenticator app first (sign out and in again)'; end if;
  if exists (select 1 from public.app_settings where payments_required) then
    raise exception 'Pay at checkout: this marketplace takes card payments';
  end if;
  return public._reserve(auth.uid(), p_items, 'placed', 0, null);
end $$;

revoke all on function public._ship_quote(jsonb, text, jsonb, text, int, numeric, boolean) from public;
grant execute on function public._ship_quote(jsonb, text, jsonb, text, int, numeric, boolean) to anon, authenticated;
revoke all on function public.ship_quote(uuid, text, int, numeric, boolean) from public;
grant execute on function public.ship_quote(uuid, text, int, numeric, boolean) to anon, authenticated;
revoke all on function public._reserve(uuid, jsonb, text, numeric, bigint) from public, anon, authenticated;
revoke all on function public.buy_cart(jsonb) from public, anon;
grant execute on function public.buy_cart(jsonb) to authenticated;

-- ---------- browse categories: "Most popular" and "Just listed" ----------
-- Most popular: distinct buyers (x3), people who wishlisted it (x2) and sellers listing it (x1) in the last
-- p_days days, per printing. It returns counts only, never who, so it can read the private tables.
create index if not exists listings_recent on public.listings (game, created_at desc) where status = 'active';
create or replace function public.popular_cards(p_game text, p_days int default 30, p_limit int default 48)
returns table (card_key text, card_name text, buyers int, wishers int, sellers int, score int)
language sql stable security definer set search_path = public as $$
  with since as (select now() - make_interval(days => least(greatest(coalesce(p_days, 30), 1), 365)) as t),
  ev as (
    select o.card_key, o.card_name, 'b' as k, o.buyer_id as who from public.orders o, since
      where o.game = p_game and o.created_at >= since.t and o.status in ('placed', 'shipped', 'received') and not o.lot
    union all
    select w.card_key, w.card_name, 'w', w.user_id from public.wishlist w, since
      where w.game = p_game and w.created_at >= since.t
    union all
    select l.card_key, l.card_name, 's', l.seller_id from public.listings l, since
      where l.game = p_game and l.status = 'active' and l.quantity > 0 and l.created_at >= since.t and not l.lot and not public.seller_away(l.seller_id)
  ), agg as (
    select ev.card_key, max(ev.card_name) as card_name,
      (count(distinct who) filter (where k = 'b'))::int as buyers,
      (count(distinct who) filter (where k = 'w'))::int as wishers,
      (count(distinct who) filter (where k = 's'))::int as sellers
    from ev group by ev.card_key
  )
  select card_key, card_name, buyers, wishers, sellers, 3 * buyers + 2 * wishers + sellers as score
  from agg order by score desc, card_name, card_key limit least(greatest(coalesce(p_limit, 48), 1), 100);
$$;
revoke all on function public.popular_cards(text, int, int) from public;
grant execute on function public.popular_cards(text, int, int) to anon, authenticated;

-- ---------- offers on card tiles: cheapest price and number of offers per printing ----------
-- Active listings are public already (row level security above), so this runs as the caller.
drop function if exists public.offer_summary(text, text[]);
create or replace function public.offer_summary(p_game text, p_keys text[])
returns table (card_key text, min_price numeric, offers int, copies int, offerable int)
language sql stable set search_path = public as $$
  select l.card_key, min(l.price), count(*)::int, sum(l.quantity)::int, count(*) filter (where l.accepts_offers)::int
  from public.listings l
  where l.game = p_game and l.card_key = any (p_keys[1:300]) and l.status = 'active' and l.quantity > 0
  group by l.card_key;
$$;
revoke all on function public.offer_summary(text, text[]) from public;
grant execute on function public.offer_summary(text, text[]) to anon, authenticated;

-- ---------- owner dashboard ----------
-- Who may see site-wide numbers. Nobody can add themselves from the site: there is no insert policy.
-- Add the owner once in the SQL Editor (it runs as the database owner):
--   insert into public.admins (user_id) select id from auth.users where email = 'you@example.com' on conflict do nothing;
create table if not exists public.admins (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.admins enable row level security;
revoke all on public.admins from anon, authenticated;
grant select on public.admins to authenticated;
drop policy if exists "admins see their own row" on public.admins;
create policy "admins see their own row" on public.admins for select to authenticated using (user_id = auth.uid());

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- Site-wide numbers for the last p_days days (1-365): totals, one row per day, per game, top sellers, top cards, countries.
-- "Sales" are order lines (one per listing bought); cancelled ones do not count. Amounts in euros.
create or replace function public.admin_stats(p_days int default 30) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  n int := least(greatest(coalesce(p_days, 30), 1), 365);
  since timestamptz := date_trunc('day', now()) - make_interval(days => n - 1);
  res jsonb;
begin
  if not public.is_admin() then
    raise exception 'Only the site owner can see these numbers' using errcode = '42501';
  end if;
  with s as (select * from public.orders where created_at >= since and status <> 'cancelled'),
  al as (select * from public.listings where status = 'active' and quantity > 0)
  select jsonb_build_object(
    'days', n, 'since', since::date, 'generated', now(),
    'totals', jsonb_build_object(
      'users', (select count(*) from public.profiles),
      'new_users', (select count(*) from public.profiles where created_at >= since),
      'sellers', (select count(distinct seller_id) from al),
      'listings', (select count(*) from al),
      'copies', (select coalesce(sum(quantity), 0) from al),
      'stock_value', (select coalesce(sum(price * quantity), 0) from al),
      'new_listings', (select count(*) from public.listings where created_at >= since),
      'sales', (select count(*) from s),
      'cards_sold', (select coalesce(sum(quantity), 0) from s),
      'revenue', (select coalesce(sum(total), 0) from s),
      'buyers', (select count(distinct buyer_id) from s),
      'cancelled', (select count(*) from public.orders where created_at >= since and status = 'cancelled'),
      'wishlist', (select count(*) from public.wishlist),
      'sales_all_time', (select count(*) from public.orders where status <> 'cancelled'),
      'revenue_all_time', (select coalesce(sum(total), 0) from public.orders where status <> 'cancelled')),
    'daily', (select coalesce(jsonb_agg(jsonb_build_object(
        'day', d::date,
        'signups', (select count(*) from public.profiles p where p.created_at >= d and p.created_at < d + interval '1 day'),
        'listings', (select count(*) from public.listings l where l.created_at >= d and l.created_at < d + interval '1 day'),
        'sales', (select count(*) from s where s.created_at >= d and s.created_at < d + interval '1 day'),
        'revenue', (select coalesce(sum(total), 0) from s where s.created_at >= d and s.created_at < d + interval '1 day'))
        order by d), '[]')
      from generate_series(since, date_trunc('day', now()), interval '1 day') d),
    'games', (select coalesce(jsonb_agg(g order by g->>'game'), '[]') from (
      select jsonb_build_object('game', x.game,
        'listings', (select count(*) from al where al.game = x.game),
        'copies', (select coalesce(sum(quantity), 0) from al where al.game = x.game),
        'sales', (select count(*) from s where s.game = x.game),
        'revenue', (select coalesce(sum(total), 0) from s where s.game = x.game)) g
      from (values ('magic'), ('onepiece'), ('pokemon'), ('yugioh'), ('dbsfw'), ('dbsm')) x(game)) q),
    'top_sellers', (select coalesce(jsonb_agg(t order by (t->>'revenue')::numeric desc, t->>'username'), '[]') from (
      select jsonb_build_object('username', p.username, 'country', p.country_code, 'sales', count(*), 'revenue', sum(s.total)) t
      from s join public.profiles p on p.id = s.seller_id group by p.id order by sum(s.total) desc, p.username limit 10) q),
    'top_cards', (select coalesce(jsonb_agg(t order by (t->>'cards')::int desc, t->>'card_name'), '[]') from (
      select jsonb_build_object('game', s.game, 'card_key', s.card_key, 'card_name', max(s.card_name), 'set_code', max(s.set_code),
        'cards', sum(s.quantity), 'revenue', sum(s.total)) t
      from s group by s.game, s.card_key order by sum(s.quantity) desc, max(s.card_name) limit 10) q),
    'countries', (select coalesce(jsonb_agg(t order by (t->>'users')::int desc, t->>'country'), '[]') from (
      select jsonb_build_object('country', coalesce(country_code, '—'), 'users', count(*)) t
      from public.profiles group by country_code order by count(*) desc limit 12) q)
  ) into res;
  return res;
end $$;
revoke all on function public.admin_stats(int) from public, anon;
grant execute on function public.admin_stats(int) to authenticated;

-- =====================================================================
-- Emails: the bell's notifications also go out by email (supabase/functions/mail, every few minutes),
-- one email per member per run, in the member's language. Each member chooses which kinds.
-- =====================================================================
create table if not exists public.notify_prefs (
  user_id uuid primary key default auth.uid() references public.profiles (id) on delete cascade,
  email_alerts boolean not null default true,
  email_orders boolean not null default true,
  lang text not null default 'en' check (lang in ('en', 'de', 'fr', 'it', 'es', 'el')),
  updated_at timestamptz not null default now()
);
alter table public.notify_prefs enable row level security;
drop policy if exists "own email settings" on public.notify_prefs;
create policy "own email settings" on public.notify_prefs for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.notify_prefs from anon;
drop trigger if exists notify_prefs_touch on public.notify_prefs;
create trigger notify_prefs_touch before update on public.notify_prefs for each row execute function public.touch();

alter table public.notifications add column if not exists emailed_at timestamptz;
create index if not exists notifications_unmailed on public.notifications (id) where emailed_at is null;

-- take the notifications still to email (at most p_limit), mark them sent, and return them per member.
-- Ones older than a day, or of a kind the member does not want by email, are marked and never sent.
create or replace function public.mail_claim(p_limit int default 300)
returns table (user_id uuid, email text, username text, lang text, ids bigint[], items jsonb)
language plpgsql security definer set search_path = public as $$
begin
  update public.notifications n set emailed_at = now()
  where n.emailed_at is null and (n.created_at < now() - interval '1 day' or not exists (
    select 1 from auth.users u left join public.notify_prefs p on p.user_id = u.id
    where u.id = n.user_id and u.email is not null and u.email <> ''
      and case n.kind when 'wish' then coalesce(p.email_alerts, true) when 'follow' then coalesce(p.email_alerts, true) when 'search' then coalesce(p.email_alerts, true) when 'support' then true when 'order' then coalesce(p.email_orders, true)
                      when 'message' then coalesce(p.email_orders, true) when 'offer' then coalesce(p.email_orders, true) else false end));
  return query
  with picked as (
    select n.id from public.notifications n where n.emailed_at is null
    order by n.id limit greatest(1, least(p_limit, 1000)) for update skip locked
  ), done as (
    update public.notifications n set emailed_at = now() from picked where n.id = picked.id returning n.*
  )
  select d.user_id, u.email::text, max(pr.username), coalesce(max(p.lang), 'en'), array_agg(d.id order by d.id),
         jsonb_agg(jsonb_build_object('kind', d.kind, 'title', d.title, 'body', d.body, 'link', d.link) order by d.id)
  from done d join auth.users u on u.id = d.user_id join public.profiles pr on pr.id = d.user_id
  left join public.notify_prefs p on p.user_id = d.user_id
  group by d.user_id, u.email;
end $$;
-- an email that could not be sent: try these again on the next run
create or replace function public.mail_release(p_ids bigint[]) returns void
language sql security definer set search_path = public as $$
  update public.notifications set emailed_at = null where id = any(p_ids) and created_at > now() - interval '1 day';
$$;
revoke all on function public.mail_claim(int) from public, anon, authenticated;
revoke all on function public.mail_release(bigint[]) from public, anon, authenticated;

-- =====================================================================
-- Listing photos: up to 4 per listing, in the public storage bucket "listing-photos".
-- Each seller writes only in a folder named after their account id; a listing names its photos by path.
-- The site also stores a small copy next to each photo, with "_t" before the extension.
-- =====================================================================
create or replace function public.photos_ok(p_seller uuid, p text[]) returns boolean
language sql immutable as $$
  select cardinality(p) <= 4 and coalesce(bool_and(x ~ ('^' || p_seller::text || '/[A-Za-z0-9_-]{8,64}\.(webp|jpg)$')), true)
  from unnest(p) x
$$;
alter table public.listings add column if not exists photos text[] not null default '{}';
alter table public.listings drop constraint if exists listings_photos_ok;
alter table public.listings add constraint listings_photos_ok check (public.photos_ok(seller_id, photos));

do $$
begin
  if to_regclass('storage.buckets') is null then return; end if;
  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('listing-photos', 'listing-photos', true, 1048576, array['image/webp', 'image/jpeg'])
  on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
  drop policy if exists "listing photos: add to own folder" on storage.objects;
  create policy "listing photos: add to own folder" on storage.objects for insert to authenticated
    with check (bucket_id = 'listing-photos' and (storage.foldername(name))[1] = auth.uid()::text);
  drop policy if exists "listing photos: see own folder" on storage.objects;
  create policy "listing photos: see own folder" on storage.objects for select to authenticated
    using (bucket_id = 'listing-photos' and (storage.foldername(name))[1] = auth.uid()::text);
  drop policy if exists "listing photos: delete from own folder" on storage.objects;
  create policy "listing photos: delete from own folder" on storage.objects for delete to authenticated
    using (bucket_id = 'listing-photos' and (storage.foldername(name))[1] = auth.uid()::text);
exception when insufficient_privilege then
  raise warning 'Listing photos: could not set up the storage bucket here. Make it in Storage: a public bucket "listing-photos" whose authenticated users may insert, select and delete in the folder named after their own id.';
end $$;

-- =====================================================================
-- Messages: the buyer and the seller of an order write to each other.
-- One conversation per parcel: the site uses the first order of the ship group.
-- =====================================================================
create table if not exists public.messages (
  id bigint generated always as identity primary key,
  order_id bigint not null references public.orders (id) on delete cascade,
  sender_id uuid not null references public.profiles (id) on delete cascade,
  body text not null check (length(body) between 1 and 1000),
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index if not exists messages_order on public.messages (order_id, id);
create index if not exists messages_unread on public.messages (order_id) where read_at is null;
alter table public.messages enable row level security;
drop policy if exists "order parties read messages" on public.messages;
create policy "order parties read messages" on public.messages for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id and auth.uid() in (o.buyer_id, o.seller_id)));
revoke all on public.messages from anon;
revoke insert, update, delete on public.messages from authenticated;

create or replace function public.send_message(p_order bigint, p_body text)
returns public.messages language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  txt text := btrim(coalesce(p_body, ''));
  o public.orders;
  m public.messages;
  who uuid;
  nm text;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if txt = '' then raise exception 'Write a message first'; end if;
  if length(txt) > 1000 then raise exception 'Keep a message under 1,000 characters'; end if;
  select * into o from public.orders where id = p_order;
  if not found or me not in (o.buyer_id, o.seller_id) then raise exception 'Order not found'; end if;
  if o.status = 'awaiting_payment' then raise exception 'Messages open once the order is paid'; end if;
  if public.blocked_between(o.buyer_id, o.seller_id) then raise exception 'One of you has blocked the other. Use Contact support for this order'; end if;
  if (select count(*) from public.messages where sender_id = me and created_at > now() - interval '1 hour') >= 60 then
    raise exception 'Too many messages. Wait a while and try again';
  end if;
  insert into public.messages (order_id, sender_id, body) values (p_order, me, txt) returning * into m;
  who := case when me = o.buyer_id then o.seller_id else o.buyer_id end;
  select username into nm from public.profiles where id = me;
  -- one unread notification per conversation is enough
  if not exists (select 1 from public.notifications where user_id = who and kind = 'message' and ref = p_order and read_at is null) then
    insert into public.notifications (user_id, kind, ref, title, body, link)
    values (who, 'message', p_order, 'Message from ' || nm, left(txt, 140), 'msg/' || p_order);
  end if;
  return m;
end $$;
create or replace function public.read_messages(p_order bigint) returns void
language sql security definer set search_path = public as $$
  update public.messages m set read_at = now()
  from public.orders o
  where m.order_id = p_order and o.id = m.order_id and m.read_at is null and m.sender_id <> auth.uid()
    and auth.uid() in (o.buyer_id, o.seller_id);
$$;
revoke all on function public.send_message(bigint, text) from public, anon;
grant execute on function public.send_message(bigint, text) to authenticated;
revoke all on function public.read_messages(bigint) from public, anon;
grant execute on function public.read_messages(bigint) to authenticated;

-- =====================================================================
-- Price offers: a buyer offers less than the asking price; the seller accepts or declines.
-- A pending offer lasts 3 days. An accepted one can be bought at its price within 48 hours (see _reserve).
-- Sellers can refuse offers per listing (listings.accepts_offers).
-- =====================================================================
create index if not exists offers_buyer on public.offers (buyer_id, created_at desc);
create index if not exists offers_seller on public.offers (seller_id, created_at desc);
create index if not exists offers_listing on public.offers (listing_id);
alter table public.offers enable row level security;
drop policy if exists "offer parties read offers" on public.offers;
create policy "offer parties read offers" on public.offers for select to authenticated
  using (auth.uid() in (buyer_id, seller_id));
revoke all on public.offers from anon;
revoke insert, update, delete on public.offers from authenticated;

create or replace function public.make_offer(p_listing bigint, p_qty int, p_price numeric)
returns public.offers language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  l public.listings;
  b public.offers;
  pr numeric := round(p_price, 2);
  nm text;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into l from public.listings where id = p_listing;
  if not found or l.status <> 'active' or l.quantity < 1 then raise exception 'This listing is no longer for sale'; end if;
  if not l.accepts_offers then raise exception 'This seller does not take offers on this listing'; end if;
  if public.seller_away(l.seller_id) then raise exception 'This seller is on holiday'; end if;
  if l.seller_id = me then raise exception 'That is your own listing'; end if;
  if public.blocked_between(me, l.seller_id) then raise exception 'This seller does not take offers from you'; end if;
  if p_qty is null or p_qty < 1 or p_qty > l.quantity then raise exception 'Choose 1 to % cards', l.quantity; end if;
  if pr is null or pr < 0.02 then raise exception 'Offer at least €0.02 a card'; end if;
  if pr >= l.price then raise exception 'Offer less than the asking price, or buy it now'; end if;
  if (select count(*) from public.offers where buyer_id = me and status = 'pending' and expires_at > now()) >= 30 then
    raise exception 'You have 30 open offers. Wait for answers first';
  end if;
  -- a new offer replaces your open one on the same listing (and its unread, unsent alert)
  delete from public.notifications where kind = 'offer' and read_at is null and emailed_at is null
    and ref in (select id from public.offers where buyer_id = me and listing_id = l.id and status = 'pending');
  update public.offers set status = 'withdrawn', decided_at = now()
    where buyer_id = me and listing_id = l.id and status = 'pending';
  insert into public.offers (listing_id, buyer_id, seller_id, game, card_key, card_name, quantity, price, asking)
  values (l.id, me, l.seller_id, l.game, l.card_key, l.card_name, p_qty, pr, l.price) returning * into b;
  select username into nm from public.profiles where id = me;
  insert into public.notifications (user_id, kind, ref, title, body, link)
  values (l.seller_id, 'offer', b.id, 'Offer: ' || p_qty || '× ' || l.card_name,
          format('€%s each · asking €%s · %s', to_char(pr, 'FM999990.00'), to_char(l.price, 'FM999990.00'), nm), 'account/offers');
  return b;
end $$;

create or replace function public.answer_offer(p_offer bigint, p_accept boolean)
returns public.offers language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  b public.offers;
  l public.listings;
begin
  select * into b from public.offers where id = p_offer for update;
  if not found or b.seller_id is distinct from me then raise exception 'Offer not found'; end if;
  if b.status <> 'pending' then raise exception 'This offer was already answered or withdrawn'; end if;
  if b.expires_at < now() then raise exception 'This offer has expired'; end if;
  if p_accept then
    select * into l from public.listings where id = b.listing_id;
    if not found or l.status <> 'active' or l.quantity < b.quantity then
      raise exception 'You no longer have % of this card for sale', b.quantity;
    end if;
    update public.offers set status = 'accepted', decided_at = now(), expires_at = now() + interval '48 hours'
      where id = b.id returning * into b;
    insert into public.notifications (user_id, kind, ref, title, body, link)
    values (b.buyer_id, 'offer', b.id, 'Offer accepted: ' || b.quantity || '× ' || b.card_name,
            format('€%s each · buy within 48 hours', to_char(b.price, 'FM999990.00')), 'account/offers');
  else
    update public.offers set status = 'declined', decided_at = now() where id = b.id returning * into b;
    insert into public.notifications (user_id, kind, ref, title, body, link)
    values (b.buyer_id, 'offer', b.id, 'Offer declined: ' || b.quantity || '× ' || b.card_name,
            format('€%s each', to_char(b.price, 'FM999990.00')), 'account/offers');
  end if;
  return b;
end $$;

create or replace function public.withdraw_offer(p_offer bigint)
returns void language sql security definer set search_path = public as $$
  update public.offers set status = 'withdrawn', decided_at = now()
  where id = p_offer and buyer_id = auth.uid() and status in ('pending', 'accepted');
$$;
revoke all on function public.make_offer(bigint, int, numeric) from public, anon;
grant execute on function public.make_offer(bigint, int, numeric) to authenticated;
revoke all on function public.answer_offer(bigint, boolean) from public, anon;
grant execute on function public.answer_offer(bigint, boolean) to authenticated;
revoke all on function public.withdraw_offer(bigint) from public, anon;
grant execute on function public.withdraw_offer(bigint) to authenticated;

-- =====================================================================
-- Following sellers: a member follows a shop and hears when it lists new cards.
-- Who follows whom is private to the follower; a shop sees only how many follow it.
-- =====================================================================
create table if not exists public.follows (
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  seller_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, seller_id),
  check (user_id <> seller_id)
);
create index if not exists follows_seller on public.follows (seller_id);
alter table public.follows enable row level security;
drop policy if exists "own follows" on public.follows;
create policy "own follows" on public.follows for select to authenticated using (user_id = auth.uid());
drop policy if exists "follow" on public.follows;
create policy "follow" on public.follows for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "unfollow" on public.follows;
create policy "unfollow" on public.follows for delete to authenticated using (user_id = auth.uid());
revoke update on public.follows from anon, authenticated;
revoke all on public.follows from anon;

create or replace function public.follower_count(p_seller uuid) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from public.follows where seller_id = p_seller;
$$;
revoke all on function public.follower_count(uuid) from public;
grant execute on function public.follower_count(uuid) to anon, authenticated;

-- new listings: one notification per follower and shop, kept up to date until it is read or emailed
create or replace function public.notify_followers() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record; n_id bigint; since timestamptz; cnt int; names text;
begin
  for r in select nw.seller_id, max(p.username) as username from nw join public.profiles p on p.id = nw.seller_id
           where nw.status = 'active' and nw.quantity > 0 group by nw.seller_id loop
    if public.seller_away(r.seller_id) then continue; end if;
    -- followers with an open notification for this shop: refresh it
    for n_id, since in select n.id, n.created_at from public.notifications n join public.follows f on f.user_id = n.user_id
               where f.seller_id = r.seller_id and n.kind = 'follow' and n.link = 'seller/' || r.username
                 and n.read_at is null and n.emailed_at is null loop
      select count(*), string_agg(card_name, ', ' order by id desc) filter (where rn <= 3) into cnt, names
        from (select id, card_name, row_number() over (order by id desc) as rn from public.listings
              where seller_id = r.seller_id and status = 'active' and created_at >= since) x;
      update public.notifications set title = r.username || case when cnt = 1 then ' listed a new card' else ' listed ' || cnt || ' new cards' end,
        body = names || case when cnt > 3 then ' …' else '' end where id = n_id;
    end loop;
    -- the rest of the followers: a new one
    select count(*), string_agg(card_name, ', ' order by id desc) filter (where rn <= 3) into cnt, names
      from (select id, card_name, row_number() over (order by id desc) as rn from nw where seller_id = r.seller_id and status = 'active' and quantity > 0) x;
    insert into public.notifications (user_id, kind, title, body, link)
    select f.user_id, 'follow', r.username || case when cnt = 1 then ' listed a new card' else ' listed ' || cnt || ' new cards' end,
           names || case when cnt > 3 then ' …' else '' end, 'seller/' || r.username
    from public.follows f
    where f.seller_id = r.seller_id and not exists (select 1 from public.notifications n where n.user_id = f.user_id and n.kind = 'follow'
      and n.link = 'seller/' || r.username and n.read_at is null and n.emailed_at is null);
  end loop;
  return null;
end $$;
drop trigger if exists listings_followers on public.listings;
create trigger listings_followers after insert on public.listings referencing new table as nw
  for each statement execute function public.notify_followers();

-- =====================================================================
-- Contact support: a member writes to the site owner, about an order or in general.
-- The member sees their own requests; admins see all of them (with the member's email, to answer by email).
-- =====================================================================
create table if not exists public.support_requests (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  order_id bigint references public.orders (id) on delete set null,
  topic text not null check (topic in ('not_arrived', 'wrong_card', 'condition', 'payment', 'other')),
  body text not null check (length(body) between 1 and 2000),
  status text not null default 'open' check (status in ('open', 'closed')),
  created_at timestamptz not null default now(),
  closed_at timestamptz
);
create index if not exists support_user on public.support_requests (user_id, created_at desc);
create index if not exists support_open on public.support_requests (created_at desc) where status = 'open';
alter table public.support_requests enable row level security;
drop policy if exists "own support requests" on public.support_requests;
create policy "own support requests" on public.support_requests for select to authenticated using (user_id = auth.uid());
revoke insert, update, delete on public.support_requests from anon, authenticated;

create or replace function public.contact_support(p_order bigint, p_topic text, p_body text)
returns public.support_requests
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); o public.orders; r public.support_requests; who text; t text;
begin
  if me is null then raise exception 'Sign in first'; end if;
  p_body := btrim(coalesce(p_body, ''));
  if p_body = '' then raise exception 'Write what happened first'; end if;
  if length(p_body) > 2000 then raise exception 'Keep it under 2,000 characters'; end if;
  if p_topic is null or p_topic not in ('not_arrived', 'wrong_card', 'condition', 'payment', 'other') then raise exception 'Choose what it is about'; end if;
  if p_order is not null then
    select * into o from public.orders where id = p_order and (buyer_id = me or seller_id = me);
    if not found then raise exception 'Order not found'; end if;
  end if;
  if (select count(*) from public.support_requests where user_id = me and created_at > now() - interval '1 day') >= 10 then
    raise exception 'You have sent 10 requests today. We will answer those first';
  end if;
  insert into public.support_requests (user_id, order_id, topic, body) values (me, p_order, p_topic, p_body) returning * into r;
  select username into who from public.profiles where id = me;
  t := case p_topic when 'not_arrived' then 'Not arrived' when 'wrong_card' then 'Wrong card' when 'condition' then 'Condition' when 'payment' then 'Payment' else 'Other' end;
  insert into public.notifications (user_id, kind, ref, title, body, link)
  select a.user_id, 'support', r.id, 'Support: ' || t, who || coalesce(' · Order #' || p_order, '') || ' · ' || left(p_body, 140), 'admin'
  from public.admins a where a.user_id <> me;
  return r;
end $$;
revoke all on function public.contact_support(bigint, text, text) from public, anon;
grant execute on function public.contact_support(bigint, text, text) to authenticated;

-- the owner's list, newest first, with the member's email and the order
create or replace function public.admin_support(p_status text default 'open')
returns table (id bigint, created_at timestamptz, status text, topic text, body text, order_id bigint, username text, email text,
  order_role text, card_name text, order_total numeric, order_status text, other_username text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only the site owner can see this'; end if;
  return query
  select s.id, s.created_at, s.status, s.topic, s.body, s.order_id, p.username, u.email::text,
         case when o.id is null then null when o.buyer_id = s.user_id then 'buyer' else 'seller' end,
         o.card_name, o.total, o.status, op.username
  from public.support_requests s join public.profiles p on p.id = s.user_id join auth.users u on u.id = s.user_id
  left join public.orders o on o.id = s.order_id
  left join public.profiles op on op.id = case when o.buyer_id = s.user_id then o.seller_id else o.buyer_id end
  where p_status is null or s.status = p_status
  order by s.created_at desc limit 300;
end $$;
revoke all on function public.admin_support(text) from public, anon;
grant execute on function public.admin_support(text) to authenticated;

create or replace function public.admin_set_support(p_id bigint, p_status text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only the site owner can do this'; end if;
  if p_status not in ('open', 'closed') then raise exception 'Unknown status'; end if;
  update public.support_requests set status = p_status, closed_at = case when p_status = 'closed' then now() end where id = p_id;
  if not found then raise exception 'Request not found'; end if;
end $$;
revoke all on function public.admin_set_support(bigint, text) from public, anon;
grant execute on function public.admin_set_support(bigint, text) to authenticated;

-- =====================================================================
-- Tracking numbers: the seller adds the parcel's carrier and number, before or after marking it shipped.
-- It goes on every order of the parcel; a number added after shipping is announced to the buyer.
-- =====================================================================
create or replace function public.set_tracking(p_order bigint, p_carrier text, p_number text) returns int
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); o public.orders; n int; was text;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into o from public.orders where id = p_order and seller_id = me;
  if not found then raise exception 'Order not found'; end if;
  if o.status not in ('placed', 'shipped') then raise exception 'This order is already closed'; end if;
  p_number := nullif(upper(regexp_replace(coalesce(p_number, ''), '\s+', '', 'g')), '');
  if p_number is not null and p_number !~ '^[A-Z0-9][A-Z0-9-]{3,39}$' then raise exception 'A tracking number has 4 to 40 letters and digits'; end if;
  p_carrier := case when p_number is null then null else nullif(btrim(coalesce(p_carrier, '')), '') end;
  if p_carrier is not null and p_carrier !~ '^[a-z0-9]{2,20}$' then raise exception 'Choose the carrier from the list'; end if;
  was := o.tracking_number;
  update public.orders set tracking_carrier = p_carrier, tracking_number = p_number
  where seller_id = me and status in ('placed', 'shipped') and (id = o.id or (o.ship_group is not null and ship_group = o.ship_group));
  get diagnostics n = row_count;
  if o.status = 'shipped' and p_number is not null and p_number is distinct from was then
    insert into public.notifications (user_id, kind, ref, title, body, link)
    values (o.buyer_id, 'order', o.id, 'Tracking added: ' || o.quantity || '× ' || o.card_name, format('Order #%s · Tracking %s', o.id, p_number), 'account/purchases');
  end if;
  return n;
end $$;
revoke all on function public.set_tracking(bigint, text, text) from public, anon;
grant execute on function public.set_tracking(bigint, text, text) to authenticated;

-- =====================================================================
-- Postal addresses: private to each member. A copy of the buyer's address goes on each order when it is
-- bought (orders.ship_address, see _reserve), so the seller can send the parcel and print a label.
-- The same row holds a seller's invoice details (business name, VAT number, how VAT is shown).
-- =====================================================================
create table if not exists public.addresses (
  user_id uuid primary key default auth.uid() references public.profiles (id) on delete cascade,
  name text not null check (length(btrim(name)) between 2 and 80),
  line1 text not null check (length(btrim(line1)) between 2 and 100),
  line2 text check (line2 is null or length(line2) <= 100),
  postcode text check (postcode is null or length(postcode) <= 12),
  city text not null check (length(btrim(city)) between 1 and 60),
  company text check (company is null or length(company) <= 100),
  vat_id text check (vat_id is null or vat_id ~ '^[A-Z]{2}[A-Z0-9]{2,13}$'),
  vat_mode text not null default 'none' check (vat_mode in ('none', 'incl', 'margin')),
  vat_rate numeric(4, 2) check (vat_rate is null or (vat_rate > 0 and vat_rate < 30)),
  inv_note text check (inv_note is null or length(inv_note) <= 300),
  updated_at timestamptz not null default now(),
  check (vat_mode <> 'incl' or vat_rate is not null)
);
alter table public.addresses enable row level security;
drop policy if exists "own address" on public.addresses;
create policy "own address" on public.addresses for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.addresses from anon;
drop trigger if exists addresses_touch on public.addresses;
create trigger addresses_touch before update on public.addresses for each row execute function public.touch();

-- =====================================================================
-- Problems with an order: the buyer reports one per parcel (not arrived, wrong card, worse condition, cards missing)
-- and asks for a refund. The seller has 3 days to agree or say no. If the seller says no or does not answer, the
-- buyer can ask Binderhub to decide; the site owner (admins) then decides the refund. While a problem is open the
-- parcel is not counted as received automatically, so card payments stay held.
-- A refund on card payments goes back through Stripe; one the seller was already paid is done by hand (manual).
-- Without card payments the seller refunds the buyer directly; the site keeps the record.
-- =====================================================================
create table if not exists public.order_problems (
  id bigint generated always as identity primary key,
  order_id bigint not null references public.orders (id),
  ship_group uuid,
  buyer_id uuid not null references public.profiles (id),
  seller_id uuid not null references public.profiles (id),
  reason text not null check (reason in ('not_arrived', 'wrong_card', 'condition', 'missing', 'other')),
  body text not null check (length(body) between 1 and 2000),
  photos text[] not null default '{}' check (cardinality(photos) <= 4),
  want numeric(12, 2) not null check (want > 0),
  refund numeric(12, 2),
  status text not null default 'open' check (status in ('open', 'declined', 'escalated', 'refunded', 'closed')),
  seller_note text check (seller_note is null or length(seller_note) <= 1000),
  decision_note text check (decision_note is null or length(decision_note) <= 1000),
  decided_by text check (decided_by in ('seller', 'admin', 'buyer')),
  manual boolean not null default false,
  answer_by timestamptz not null default now() + interval '3 days',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz
);
create unique index if not exists problems_one_active on public.order_problems (order_id) where status in ('open', 'declined', 'escalated');
create index if not exists problems_buyer on public.order_problems (buyer_id, created_at desc);
create index if not exists problems_seller on public.order_problems (seller_id, created_at desc);
create index if not exists problems_active on public.order_problems (created_at desc) where status in ('open', 'declined', 'escalated');
alter table public.order_problems enable row level security;
drop policy if exists "problem parties read problems" on public.order_problems;
create policy "problem parties read problems" on public.order_problems for select to authenticated
  using (auth.uid() in (buyer_id, seller_id));
revoke all on public.order_problems from anon;
revoke insert, update, delete on public.order_problems from authenticated;
drop trigger if exists order_problems_touch on public.order_problems;
create trigger order_problems_touch before update on public.order_problems for each row execute function public.touch();

-- the orders of a parcel that a problem can be about: shipped or received
create or replace function public._parcel(p_order bigint) returns setof public.orders
language sql stable security definer set search_path = public as $$
  select o2.* from public.orders o join public.orders o2
    on o2.id = o.id or (o.ship_group is not null and o2.ship_group = o.ship_group and o2.buyer_id = o.buyer_id and o2.seller_id = o.seller_id)
  where o.id = p_order and o2.status in ('shipped', 'received') order by o2.id;
$$;
revoke all on function public._parcel(bigint) from public, anon, authenticated;

-- what a problem is about, for the other side's notification: "2× Dark Magician" or "5 cards"
create or replace function public._problem_note(p public.order_problems, p_to uuid, p_title text)
returns void language plpgsql security definer set search_path = public as $$
declare n int; nm text; q int;
begin
  select count(*), sum(quantity), min(card_name) into n, q, nm from public._parcel(p.order_id);
  insert into public.notifications (user_id, kind, ref, title, body, link)
  values (p_to, 'order', p.order_id, p_title || ': ' || case when n = 1 then q || '× ' || nm else q || ' cards' end,
          format('Order #%s · Refund €%s', p.order_id, to_char(coalesce(p.refund, p.want), 'FM999999990.00')),
          case when p_to = p.buyer_id then 'account/purchases' else 'orders' end);
end $$;
revoke all on function public._problem_note(public.order_problems, uuid, text) from public, anon, authenticated;

-- give back p_amount of a parcel, order by order. Card payments still held are refunded through Stripe;
-- returns true when part of it was already paid out to the seller (the owner refunds that by hand)
create or replace function public._refund_parcel(p_order bigint, p_amount numeric) returns boolean
language plpgsql security definer set search_path = public as $$
declare o public.orders; left_ numeric := p_amount; part numeric; manual boolean := false;
begin
  for o in select * from public._parcel(p_order) loop
    exit when left_ <= 0;
    perform 1 from public.orders where id = o.id for update;
    part := least(left_, o.total + o.shipping - o.refunded);
    continue when part <= 0;
    left_ := left_ - part;
    if o.payout = 'held' then
      insert into public.payment_jobs (kind, order_id, amount) values ('refund', o.id, part);
      if part >= o.total + o.shipping - o.refunded then
        update public.orders set payout = 'refunding' where id = o.id;
      end if;
    elsif o.payout in ('transferring', 'transferred', 'failed') then
      manual := true;
    end if;
    update public.orders set refunded = refunded + part where id = o.id;
  end loop;
  return manual;
end $$;
revoke all on function public._refund_parcel(bigint, numeric) from public, anon, authenticated;

-- the buyer reports a problem (up to 60 days after the parcel was sent)
create or replace function public.report_problem(p_order bigint, p_reason text, p_body text, p_want numeric, p_photos text[] default '{}')
returns public.order_problems language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); o public.orders; root bigint; most numeric; p public.order_problems;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into o from public.orders where id = p_order and buyer_id = me;
  if not found then raise exception 'Order not found'; end if;
  if o.status not in ('shipped', 'received') then raise exception 'You can report a problem once the parcel is on its way'; end if;
  if coalesce(o.shipped_at, o.created_at) < now() - interval '60 days' then raise exception 'Problems can be reported up to 60 days after the parcel was sent'; end if;
  if p_reason is null or p_reason not in ('not_arrived', 'wrong_card', 'condition', 'missing', 'other') then raise exception 'Choose what went wrong'; end if;
  p_body := btrim(coalesce(p_body, ''));
  if p_body = '' then raise exception 'Write what happened first'; end if;
  if length(p_body) > 2000 then raise exception 'Keep it under 2,000 characters'; end if;
  p_photos := coalesce(p_photos, '{}');
  if cardinality(p_photos) > 4 or not public.photos_ok(me, p_photos) then raise exception 'Up to 4 photos'; end if;
  select min(id), sum(total + shipping - refunded) into root, most from public._parcel(p_order);
  if p_want is null or p_want < 0.01 or round(p_want, 2) > most then
    raise exception 'Ask for a refund between €0.01 and €%', to_char(most, 'FM999999990.00');
  end if;
  if exists (select 1 from public.order_problems where order_id = root and status in ('open', 'declined', 'escalated')) then
    raise exception 'A problem with this parcel is already open';
  end if;
  if (select count(*) from public.order_problems where buyer_id = me and created_at > now() - interval '1 day') >= 10 then
    raise exception 'You have reported 10 problems today. Wait for the answers first';
  end if;
  insert into public.order_problems (order_id, ship_group, buyer_id, seller_id, reason, body, photos, want)
  values (root, o.ship_group, me, o.seller_id, p_reason, p_body, p_photos, round(p_want, 2)) returning * into p;
  perform public._problem_note(p, p.seller_id, 'Problem reported');
  return p;
end $$;

-- the seller agrees to the refund, or says no (with a reason the buyer sees)
create or replace function public.answer_problem(p_id bigint, p_accept boolean, p_note text default null)
returns public.order_problems language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); p public.order_problems; m boolean;
begin
  select * into p from public.order_problems where id = p_id and seller_id = me for update;
  if not found then raise exception 'Problem not found'; end if;
  if p.status not in ('open', 'declined') then raise exception 'This problem is already settled'; end if;
  p_note := nullif(btrim(coalesce(p_note, '')), '');
  if length(p_note) > 1000 then raise exception 'Keep it under 1,000 characters'; end if;
  if p_accept then
    m := public._refund_parcel(p.order_id, p.want);
    update public.order_problems set status = 'refunded', refund = want, decided_by = 'seller', seller_note = coalesce(p_note, seller_note),
      manual = m, closed_at = now() where id = p_id returning * into p;
    perform public._problem_note(p, p.buyer_id, 'Refund agreed');
  else
    if p_note is null then raise exception 'Tell the buyer why'; end if;
    update public.order_problems set status = 'declined', seller_note = p_note where id = p_id returning * into p;
    perform public._problem_note(p, p.buyer_id, 'Refund refused');
  end if;
  return p;
end $$;

-- the buyer asks Binderhub to decide: after the seller said no, or 3 days without an answer
create or replace function public.escalate_problem(p_id bigint)
returns public.order_problems language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); p public.order_problems; who text;
begin
  select * into p from public.order_problems where id = p_id and buyer_id = me for update;
  if not found then raise exception 'Problem not found'; end if;
  if not (p.status = 'declined' or (p.status = 'open' and p.answer_by < now())) then
    raise exception 'The seller has until % to answer', to_char(p.answer_by at time zone 'UTC', 'DD Mon HH24:MI "UTC"');
  end if;
  update public.order_problems set status = 'escalated' where id = p_id returning * into p;
  perform public._problem_note(p, p.seller_id, 'Problem sent to Binderhub');
  select username into who from public.profiles where id = me;
  insert into public.notifications (user_id, kind, ref, title, body, link)
  select a.user_id, 'support', p.id, 'Support: Problem with an order', who || ' · Order #' || p.order_id || ' · Refund €' || to_char(p.want, 'FM999999990.00'), 'admin'
  from public.admins a;
  return p;
end $$;

-- the buyer closes it: sorted out, or reported by mistake
create or replace function public.close_problem(p_id bigint)
returns public.order_problems language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); p public.order_problems;
begin
  select * into p from public.order_problems where id = p_id and buyer_id = me for update;
  if not found then raise exception 'Problem not found'; end if;
  if p.status not in ('open', 'declined', 'escalated') then raise exception 'This problem is already settled'; end if;
  update public.order_problems set status = 'closed', decided_by = 'buyer', closed_at = now() where id = p_id returning * into p;
  perform public._problem_note(p, p.seller_id, 'Problem closed');
  return p;
end $$;

-- the owner's list: the problem, both sides, the parcel and the conversation about it
create or replace function public.admin_problems(p_status text default 'escalated') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r jsonb;
begin
  if not public.is_admin() then raise exception 'Only the site owner can see this'; end if;
  select coalesce(jsonb_agg(x order by (x ->> 'id')::bigint desc), '[]') into r from (
    select to_jsonb(p) || jsonb_build_object(
      'buyer', jsonb_build_object('username', b.username, 'email', bu.email),
      'seller', jsonb_build_object('username', s.username, 'email', su.email),
      'lines', (select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'qty', o.quantity, 'card_name', o.card_name, 'set_name', o.set_name,
                  'condition', o.condition, 'total', o.total, 'shipping', o.shipping, 'refunded', o.refunded, 'payout', o.payout,
                  'status', o.status, 'tracking_number', o.tracking_number, 'tracking_carrier', o.tracking_carrier) order by o.id), '[]')
                from public._parcel(p.order_id) o),
      'messages', (select coalesce(jsonb_agg(jsonb_build_object('from', case when m.sender_id = p.buyer_id then 'buyer' else 'seller' end,
                  'body', m.body, 'created_at', m.created_at) order by m.id), '[]')
                from (select * from public.messages where order_id = p.order_id order by id desc limit 50) m)) as x
    from public.order_problems p
    join public.profiles b on b.id = p.buyer_id join auth.users bu on bu.id = p.buyer_id
    join public.profiles s on s.id = p.seller_id join auth.users su on su.id = p.seller_id
    where case coalesce(p_status, 'all') when 'all' then true when 'active' then p.status in ('open', 'declined', 'escalated') else p.status = p_status end
    order by p.id desc limit 200) t;
  return r;
end $$;

-- the owner decides: a refund of p_refund (0 = the seller keeps the money)
create or replace function public.admin_decide_problem(p_id bigint, p_refund numeric, p_note text default null)
returns public.order_problems language plpgsql security definer set search_path = public as $$
declare p public.order_problems; most numeric; m boolean := false;
begin
  if not public.is_admin() then raise exception 'Only the site owner can do this'; end if;
  select * into p from public.order_problems where id = p_id for update;
  if not found then raise exception 'Problem not found'; end if;
  if p.status not in ('open', 'declined', 'escalated') then raise exception 'This problem is already settled'; end if;
  select sum(total + shipping - refunded) into most from public._parcel(p.order_id);
  p_refund := round(coalesce(p_refund, 0), 2);
  if p_refund < 0 or p_refund > coalesce(most, 0) then raise exception 'The refund can be €0 to €%', to_char(coalesce(most, 0), 'FM999999990.00'); end if;
  p_note := nullif(btrim(coalesce(p_note, '')), '');
  if length(p_note) > 1000 then raise exception 'Keep it under 1,000 characters'; end if;
  if p_refund > 0 then m := public._refund_parcel(p.order_id, p_refund); end if;
  update public.order_problems set status = case when p_refund > 0 then 'refunded' else 'closed' end, refund = p_refund,
    decided_by = 'admin', decision_note = p_note, manual = m, closed_at = now() where id = p_id returning * into p;
  perform public._problem_note(p, p.buyer_id, 'Decision');
  perform public._problem_note(p, p.seller_id, 'Decision');
  return p;
end $$;
revoke all on function public.report_problem(bigint, text, text, numeric, text[]) from public, anon;
revoke all on function public.answer_problem(bigint, boolean, text) from public, anon;
revoke all on function public.escalate_problem(bigint) from public, anon;
revoke all on function public.close_problem(bigint) from public, anon;
revoke all on function public.admin_problems(text) from public, anon;
revoke all on function public.admin_decide_problem(bigint, numeric, text) from public, anon;
grant execute on function public.report_problem(bigint, text, text, numeric, text[]) to authenticated;
grant execute on function public.answer_problem(bigint, boolean, text) to authenticated;
grant execute on function public.escalate_problem(bigint) to authenticated;
grant execute on function public.close_problem(bigint) to authenticated;
grant execute on function public.admin_problems(text) to authenticated;
grant execute on function public.admin_decide_problem(bigint, numeric, text) to authenticated;

-- =====================================================================
-- Invoices: one per parcel, once it has been sent. The seller's details (Account → Settings → Invoice details)
-- and the buyer's address are copied in when it is first opened, with the seller's next number, and never change.
-- A seller without invoice details gets a receipt instead (same layout, no VAT lines).
-- =====================================================================
create table if not exists public.invoices (
  id bigint generated always as identity primary key,
  order_id bigint not null unique references public.orders (id),
  seller_id uuid not null references public.profiles (id),
  buyer_id uuid not null references public.profiles (id),
  seq int not null,
  number text not null,
  issued_at timestamptz not null default now(),
  data jsonb not null,
  unique (seller_id, seq)
);
alter table public.invoices enable row level security;
drop policy if exists "invoice parties read invoices" on public.invoices;
create policy "invoice parties read invoices" on public.invoices for select to authenticated
  using (auth.uid() in (buyer_id, seller_id));
revoke all on public.invoices from anon;
revoke insert, update, delete on public.invoices from authenticated;

create or replace function public.issue_invoice(p_order bigint)
returns public.invoices language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); o public.orders; root bigint; inv public.invoices; a public.addresses; sp public.profiles; n int; lines jsonb; tot numeric; ship numeric; refd numeric;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into o from public.orders where id = p_order and me in (buyer_id, seller_id);
  if not found then raise exception 'Order not found'; end if;
  select min(id) into root from public._parcel(p_order);
  if root is null then raise exception 'An invoice is made once the parcel has been sent'; end if;
  select * into inv from public.invoices where order_id = root;
  if found then return inv; end if;
  -- one number at a time per seller
  select * into sp from public.profiles where id = o.seller_id for update;
  select * into inv from public.invoices where order_id = root;
  if found then return inv; end if;
  select * into a from public.addresses where user_id = o.seller_id;
  select coalesce(max(seq), 0) + 1 into n from public.invoices where seller_id = o.seller_id;
  select jsonb_agg(jsonb_build_object('id', x.id, 'qty', x.quantity, 'name', x.card_name, 'set_name', x.set_name, 'number', x.number,
           'condition', x.condition, 'language', x.language, 'foil', x.foil, 'first_ed', x.first_ed, 'signed', x.signed, 'altered', x.altered,
           'unit', x.unit_price, 'total', x.total) order by x.id), sum(x.total), sum(x.shipping), sum(x.refunded)
    into lines, tot, ship, refd from public._parcel(p_order) x;
  insert into public.invoices (order_id, seller_id, buyer_id, seq, number, data)
  values (root, o.seller_id, o.buyer_id, n, to_char(now(), 'YYYY') || '-' || lpad(n::text, 5, '0'), jsonb_strip_nulls(jsonb_build_object(
    'kind', case when a.user_id is null then 'receipt' else 'invoice' end,
    'seller', jsonb_build_object('username', sp.username, 'company', a.company, 'name', a.name, 'line1', a.line1, 'line2', a.line2,
                'postcode', a.postcode, 'city', a.city, 'country', sp.country_code, 'vat_id', a.vat_id),
    'buyer', coalesce(o.ship_address, '{}') || jsonb_build_object('username', (select username from public.profiles where id = o.buyer_id)),
    'lines', lines, 'subtotal', tot, 'shipping', ship, 'ship_method', (select ship_method from public.orders where id = root),
    'total', tot + ship, 'refunded_before', nullif(refd, 0),
    'vat_mode', coalesce(a.vat_mode, 'none'), 'vat_rate', a.vat_rate, 'note', a.inv_note,
    'order_date', (select created_at from public.orders where id = root), 'shipped_at', (select shipped_at from public.orders where id = root))))
  returning * into inv;
  return inv;
end $$;
revoke all on function public.issue_invoice(bigint) from public, anon;
grant execute on function public.issue_invoice(bigint) to authenticated;

-- =====================================================================
-- Weekly email: what happened this week for each member, sent once a week by supabase/functions/mail (POST /mail/digest).
-- Wishlist cards newly for sale (within the alert price, if set), shops followed that listed cards, and for sellers
-- their orders, parcels to send and offers waiting. Nothing to say: no email.
-- =====================================================================
alter table public.notify_prefs add column if not exists email_digest boolean not null default true;
alter table public.notify_prefs add column if not exists digest_sent_at timestamptz;

create or replace function public._digest(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare wish jsonb; wn int; shops jsonb; sales jsonb; ship int; offs int;
begin
  with hits as (
    select w.game, w.card_key, w.card_name, min(l.price) as price, count(*) as n, min(l.set_name) as set_name
    from public.wishlist w join public.listings l on l.game = w.game and l.card_key = w.card_key
    where w.user_id = p_user and l.seller_id <> p_user and l.status = 'active' and l.quantity > 0
      and l.created_at > now() - interval '7 days' and (w.max_price is null or l.price <= w.max_price)
      and not public.seller_away(l.seller_id)
    group by w.game, w.card_key, w.card_name)
  select (select coalesce(jsonb_agg(to_jsonb(h) order by h.price desc), '[]') from (select * from hits order by price desc limit 6) h),
         (select count(*) from hits) into wish, wn;
  select coalesce(jsonb_agg(jsonb_build_object('username', x.username, 'n', x.n) order by x.n desc), '[]') into shops from (
    select p.username, count(*) as n from public.follows f join public.listings l on l.seller_id = f.seller_id
      join public.profiles p on p.id = f.seller_id
    where f.user_id = p_user and l.status = 'active' and l.created_at > now() - interval '7 days' and not public.seller_away(f.seller_id)
    group by p.username order by count(*) desc limit 5) x;
  select case when count(*) > 0 then jsonb_build_object('orders', count(distinct coalesce(ship_group::text, id::text)), 'cards', sum(quantity), 'amount', sum(total)) end
    into sales from public.orders where seller_id = p_user and created_at > now() - interval '7 days' and status in ('placed', 'shipped', 'received');
  select count(distinct coalesce(ship_group::text, id::text)) into ship from public.orders where seller_id = p_user and status = 'placed';
  select count(*) into offs from public.offers where seller_id = p_user and status = 'pending' and expires_at > now();
  if wn = 0 and jsonb_array_length(shops) = 0 and sales is null and ship = 0 and offs = 0 then return null; end if;
  return jsonb_strip_nulls(jsonb_build_object('wish', wish, 'wish_total', wn, 'shops', shops, 'sales', sales, 'to_ship', ship, 'offers', offs));
end $$;
revoke all on function public._digest(uuid) from public, anon, authenticated;

-- what this week's email would say, for the member's own preview (Account → Settings)
create or replace function public.digest_preview() returns jsonb
language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then null else public._digest(auth.uid()) end;
$$;
revoke all on function public.digest_preview() from public, anon;
grant execute on function public.digest_preview() to authenticated;

-- members due this week's email (at most p_limit): marked as sent; the ones with nothing to say are skipped
create or replace function public.digest_claim(p_limit int default 200)
returns table (user_id uuid, email text, username text, lang text, data jsonb)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare r record; d jsonb;
begin
  for r in select u.id, u.email::text as email, pr.username, coalesce(np.lang, 'en') as lang
           from auth.users u join public.profiles pr on pr.id = u.id left join public.notify_prefs np on np.user_id = u.id
           where u.email is not null and u.email <> '' and coalesce(np.email_digest, true)
             and (np.digest_sent_at is null or np.digest_sent_at < now() - interval '6 days 20 hours')
           order by np.digest_sent_at nulls first limit greatest(1, least(coalesce(p_limit, 200), 1000)) loop
    insert into public.notify_prefs (user_id, digest_sent_at) values (r.id, now())
    on conflict (user_id) do update set digest_sent_at = now();
    d := public._digest(r.id);
    if d is not null then
      user_id := r.id; email := r.email; username := r.username; lang := r.lang; data := d;
      return next;
    end if;
  end loop;
end $$;
-- an email that could not be sent: try again on the next run
create or replace function public.digest_release(p_users uuid[]) returns void
language sql security definer set search_path = public as $$
  update public.notify_prefs set digest_sent_at = null where user_id = any(p_users);
$$;
revoke all on function public.digest_claim(int) from public, anon, authenticated;
revoke all on function public.digest_release(uuid[]) from public, anon, authenticated;

-- =====================================================================
-- Add to an open parcel and tracked postage (see _reserve and _ship_quote):
-- ship_tracked = the parcel goes by a tracked method; ship_untracked_ok = the buyer chose untracked postage
-- for a parcel that should have been tracked, at their own risk.
-- =====================================================================
alter table public.orders add column if not exists ship_tracked boolean not null default false;
alter table public.orders add column if not exists ship_untracked_ok boolean not null default false;
create index if not exists orders_open_parcel on public.orders (buyer_id, seller_id) where status = 'placed';

-- =====================================================================
-- Blocking a member: they cannot message you, make you offers or buy from you, and stop following you.
-- Either side's block also stops messages on orders you already have (Contact support still works).
-- =====================================================================
create table if not exists public.blocks (
  blocker_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  blocked_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index if not exists blocks_blocked on public.blocks (blocked_id);
alter table public.blocks enable row level security;
drop policy if exists "own blocks" on public.blocks;
create policy "own blocks" on public.blocks for select to authenticated using (blocker_id = auth.uid());
drop policy if exists "block" on public.blocks;
create policy "block" on public.blocks for insert to authenticated with check (blocker_id = auth.uid());
drop policy if exists "unblock" on public.blocks;
create policy "unblock" on public.blocks for delete to authenticated using (blocker_id = auth.uid());
revoke all on public.blocks from anon;
revoke update on public.blocks from authenticated;

create or replace function public.blocked_between(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.blocks where (blocker_id = a and blocked_id = b) or (blocker_id = b and blocked_id = a));
$$;
revoke all on function public.blocked_between(uuid, uuid) from public, anon, authenticated;

create or replace function public.block_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from public.blocks where blocker_id = new.blocker_id) > 500 then
    raise exception 'You can block up to 500 members';
  end if;
  delete from public.follows where user_id = new.blocked_id and seller_id = new.blocker_id;
  update public.offers set status = 'declined', decided_at = now()
  where status = 'pending' and ((seller_id = new.blocker_id and buyer_id = new.blocked_id) or (seller_id = new.blocked_id and buyer_id = new.blocker_id));
  return new;
end $$;
drop trigger if exists blocks_cleanup on public.blocks;
create trigger blocks_cleanup after insert on public.blocks for each row execute function public.block_cleanup();

-- =====================================================================
-- Two-way ratings: the seller rates the buyer of a parcel once it has been sent (one rating per order line,
-- the website uses the parcel's first order). Shown next to the buyer's name on the Orders board and the shop page.
-- =====================================================================
create table if not exists public.buyer_reviews (
  order_id bigint primary key references public.orders (id) on delete cascade,
  buyer_id uuid not null references public.profiles (id) on delete cascade,
  seller_id uuid not null references public.profiles (id) on delete cascade,
  stars int not null check (stars between 1 and 5),
  comment text check (comment is null or length(comment) <= 500),
  created_at timestamptz not null default now()
);
create index if not exists buyer_reviews_buyer on public.buyer_reviews (buyer_id, created_at desc);
alter table public.buyer_reviews enable row level security;
drop policy if exists "buyer ratings are public" on public.buyer_reviews;
create policy "buyer ratings are public" on public.buyer_reviews for select using (true);
revoke insert, update, delete on public.buyer_reviews from anon, authenticated;

create or replace function public.rate_buyer(p_order bigint, p_stars int, p_comment text default null)
returns public.buyer_reviews language plpgsql security definer set search_path = public as $$
declare o public.orders; r public.buyer_reviews;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into o from public.orders where id = p_order;
  if not found or o.seller_id <> auth.uid() then raise exception 'Order not found'; end if;
  if o.status not in ('shipped', 'received') then raise exception 'Rate the buyer once the parcel is on its way'; end if;
  -- one rating per parcel: it is kept on the parcel's first sent order
  if o.ship_group is not null then
    select * into o from public.orders where ship_group = o.ship_group and seller_id = o.seller_id and status in ('shipped', 'received') order by id limit 1;
  end if;
  if p_stars is null or p_stars not between 1 and 5 then raise exception 'Give 1 to 5 stars'; end if;
  insert into public.buyer_reviews (order_id, buyer_id, seller_id, stars, comment)
  values (o.id, o.buyer_id, o.seller_id, p_stars, nullif(trim(left(p_comment, 500)), ''))
  on conflict (order_id) do update set stars = excluded.stars, comment = excluded.comment, created_at = now()
  returning * into r;
  return r;
end $$;
revoke all on function public.rate_buyer(bigint, int, text) from public, anon;
grant execute on function public.rate_buyer(bigint, int, text) to authenticated;

-- average stars as a buyer, number of ratings, and parcels bought that arrived (public)
create or replace function public.buyer_stats(p_ids uuid[])
returns table (buyer_id uuid, rating numeric, ratings int, parcels int)
language sql stable security definer set search_path = public as $$
  select p.id,
         (select round(avg(stars), 1) from public.buyer_reviews r where r.buyer_id = p.id),
         (select count(*)::int from public.buyer_reviews r where r.buyer_id = p.id),
         (select count(distinct coalesce(o.ship_group::text, o.id::text))::int from public.orders o where o.buyer_id = p.id and o.status = 'received')
  from public.profiles p where p.id = any (p_ids[1:200]);
$$;
grant execute on function public.buyer_stats(uuid[]) to anon, authenticated;

-- =====================================================================
-- Reporting a listing: members flag a fake, wrong or otherwise bad listing; the owner looks on the dashboard
-- and takes it down or dismisses the report.
-- =====================================================================
create table if not exists public.listing_reports (
  id bigint generated always as identity primary key,
  listing_id bigint not null references public.listings (id) on delete cascade,
  reporter_id uuid not null references public.profiles (id) on delete cascade,
  seller_id uuid not null references public.profiles (id) on delete cascade,
  reason text not null check (reason in ('fake', 'wrong_card', 'photo', 'price', 'offensive', 'other')),
  body text check (body is null or length(body) <= 1000),
  status text not null default 'open' check (status in ('open', 'removed', 'dismissed')),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists listing_reports_once on public.listing_reports (listing_id, reporter_id) where status = 'open';
create index if not exists listing_reports_open on public.listing_reports (status, created_at desc);
alter table public.listing_reports enable row level security;
drop policy if exists "own reports" on public.listing_reports;
create policy "own reports" on public.listing_reports for select to authenticated using (reporter_id = auth.uid());
revoke insert, update, delete on public.listing_reports from anon, authenticated;

create or replace function public.report_listing(p_listing bigint, p_reason text, p_body text default null)
returns public.listing_reports language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); l public.listings; r public.listing_reports; txt text := nullif(btrim(coalesce(p_body, '')), '');
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into l from public.listings where id = p_listing;
  if not found or l.status <> 'active' then raise exception 'This listing is no longer for sale'; end if;
  if l.seller_id = me then raise exception 'That is your own listing'; end if;
  if p_reason is null or p_reason not in ('fake', 'wrong_card', 'photo', 'price', 'offensive', 'other') then raise exception 'Choose what is wrong'; end if;
  if p_reason = 'other' and txt is null then raise exception 'Write what is wrong'; end if;
  if length(txt) > 1000 then raise exception 'Keep it under 1,000 characters'; end if;
  if exists (select 1 from public.listing_reports where listing_id = p_listing and reporter_id = me and status = 'open') then
    raise exception 'You have already reported this listing';
  end if;
  if (select count(*) from public.listing_reports where reporter_id = me and created_at > now() - interval '1 day') >= 20 then
    raise exception 'You have reported 20 listings today. Thank you: we look at them first';
  end if;
  insert into public.listing_reports (listing_id, reporter_id, seller_id, reason, body)
  values (p_listing, me, l.seller_id, p_reason, txt) returning * into r;
  -- the owner hears once per listing while reports on it are open
  if (select count(*) from public.listing_reports where listing_id = p_listing and status = 'open') = 1 then
    insert into public.notifications (user_id, kind, ref, title, body, link)
    select a.user_id, 'support', r.id, 'Support: Listing reported', l.card_name || ' · ' || (select username from public.profiles where id = l.seller_id), 'admin'
    from public.admins a;
  end if;
  return r;
end $$;
revoke all on function public.report_listing(bigint, text, text) from public, anon;
grant execute on function public.report_listing(bigint, text, text) to authenticated;

-- open reports, one row per listing, for the owner's dashboard
create or replace function public.admin_reports(p_status text default 'open') returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only the site owner can do this'; end if;
  return coalesce((
    select jsonb_agg(x order by x ->> 'last' desc) from (
      select jsonb_build_object('listing_id', l.id, 'game', l.game, 'card_key', l.card_key, 'card_name', l.card_name,
        'set_name', l.set_name, 'condition', l.condition, 'language', l.language, 'price', l.price, 'quantity', l.quantity,
        'photos', to_jsonb(l.photos), 'listing_status', l.status, 'seller', s.username, 'seller_id', l.seller_id,
        'status', min(r.status), 'last', max(r.created_at),
        'reports', jsonb_agg(jsonb_build_object('id', r.id, 'reason', r.reason, 'body', r.body, 'by', u.username,
          'at', r.created_at, 'status', r.status) order by r.created_at)) as x
      from public.listing_reports r join public.listings l on l.id = r.listing_id
      join public.profiles s on s.id = l.seller_id join public.profiles u on u.id = r.reporter_id
      where p_status = 'all' or r.status = p_status
      group by l.id, s.username
      limit 200) t), '[]');
end $$;
revoke all on function public.admin_reports(text) from public, anon;
grant execute on function public.admin_reports(text) to authenticated;

-- take the listing down (the seller is told why) or dismiss the reports
create or replace function public.admin_decide_report(p_listing bigint, p_remove boolean, p_note text default null)
returns int language plpgsql security definer set search_path = public as $$
declare l public.listings; n int; why text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if not public.is_admin() then raise exception 'Only the site owner can do this'; end if;
  select * into l from public.listings where id = p_listing for update;
  if not found then raise exception 'Listing not found'; end if;
  update public.listing_reports set status = case when p_remove then 'removed' else 'dismissed' end, decided_at = now()
  where listing_id = p_listing and status = 'open';
  get diagnostics n = row_count;
  if p_remove then
    update public.listings set status = 'removed' where id = p_listing;
    insert into public.notifications (user_id, kind, ref, title, body, link)
    values (l.seller_id, 'support', l.id, 'Listing removed: ' || l.card_name,
            coalesce(why, 'It broke the rules for listings. Contact support if you think this is a mistake'), 'account/listings');
  end if;
  return n;
end $$;
revoke all on function public.admin_decide_report(bigint, boolean, text) from public, anon;
grant execute on function public.admin_decide_report(bigint, boolean, text) to authenticated;

-- =====================================================================
-- Saved searches: a search the member wants news about. A new or cheaper listing that matches puts a note
-- in their bell (and an email, if they get price alerts by email); at most one note per search every 30 minutes.
-- names: the English card names a search in another language stood for (the website fills it in).
-- =====================================================================
create table if not exists public.saved_searches (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  game text not null check (game in ('magic', 'pokemon', 'yugioh', 'onepiece', 'dbsfw', 'dbsm')),
  q text not null check (length(q) between 2 and 60),
  names text[] not null default '{}' check (cardinality(names) <= 30),
  set_code text check (set_code is null or length(set_code) <= 40),
  max_price numeric(10, 2) check (max_price is null or max_price > 0),
  min_cond text check (min_cond is null or min_cond in ('MT', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO')),
  lang text check (lang is null or length(lang) <= 10),
  first_ed boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists saved_searches_game on public.saved_searches (game);
alter table public.saved_searches enable row level security;
drop policy if exists "own searches" on public.saved_searches;
create policy "own searches" on public.saved_searches for select to authenticated using (user_id = auth.uid());
drop policy if exists "delete own searches" on public.saved_searches;
create policy "delete own searches" on public.saved_searches for delete to authenticated using (user_id = auth.uid());
revoke insert, update on public.saved_searches from anon, authenticated;
revoke all on public.saved_searches from anon;

create or replace function public.save_search(p_game text, p_q text, p_names text[] default '{}', p_set text default null,
  p_max numeric default null, p_cond text default null, p_lang text default null, p_first_ed boolean default false)
returns public.saved_searches language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); r public.saved_searches; v_q text := btrim(coalesce(p_q, ''));
begin
  if me is null then raise exception 'Sign in first'; end if;
  if length(v_q) < 2 or length(v_q) > 60 then raise exception 'Search for 2 to 60 letters first'; end if;
  if p_max is not null and (p_max <= 0 or p_max > 100000) then raise exception 'Write a price above €0'; end if;
  if (select count(*) from public.saved_searches where user_id = me) >= 20 then raise exception 'You can save up to 20 searches. Delete one first'; end if;
  if exists (select 1 from public.saved_searches where user_id = me and game = p_game and lower(saved_searches.q) = lower(v_q)
             and set_code is not distinct from nullif(p_set, '') and max_price is not distinct from round(p_max, 2)
             and min_cond is not distinct from nullif(p_cond, '') and lang is not distinct from nullif(p_lang, '')
             and first_ed = coalesce(p_first_ed, false)) then
    raise exception 'You have already saved this search';
  end if;
  insert into public.saved_searches (user_id, game, q, names, set_code, max_price, min_cond, lang, first_ed)
  values (me, p_game, v_q, (coalesce((select array_agg(distinct n) from unnest(coalesce(p_names, '{}')) n where length(n) between 1 and 200), '{}'))[1:30],
          nullif(p_set, ''), round(p_max, 2), nullif(p_cond, ''), nullif(p_lang, ''), coalesce(p_first_ed, false))
  returning * into r;
  return r;
end $$;
revoke all on function public.save_search(text, text, text[], text, numeric, text, text, boolean) from public, anon;
grant execute on function public.save_search(text, text, text[], text, numeric, text, text, boolean) to authenticated;

create or replace function public.cond_rank(c text) returns int language sql immutable as $$
  select array_position(array['MT', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO'], c);
$$;

create or replace function public.notify_searches() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status <> 'active' or new.quantity < 1 or public.seller_away(new.seller_id) then return new; end if;
  if tg_op = 'UPDATE' and not (new.price < old.price or old.quantity < 1 or old.status <> 'active') then return new; end if;
  insert into public.notifications (user_id, kind, ref, title, body, link)
  select s.user_id, 'search', s.id, 'Found for "' || s.q || '": ' || new.card_name,
         format('%s× %s %s at €%s', new.quantity, new.condition, new.language, to_char(new.price, 'FM999990.00'))
           || coalesce(' · ' || new.set_name, ''),
         'find/' || s.id
  from public.saved_searches s
  where s.game = new.game and s.user_id <> new.seller_id
    and (new.card_name = any (s.names) or strpos(lower(new.card_name), lower(s.q)) > 0)
    and (s.set_code is null or new.set_code = s.set_code)
    and (s.max_price is null or new.price <= s.max_price)
    and (s.min_cond is null or public.cond_rank(new.condition) <= public.cond_rank(s.min_cond))
    and (s.lang is null or new.language = s.lang)
    and (not s.first_ed or new.first_ed)
    and not public.blocked_between(s.user_id, new.seller_id)
    and not exists (select 1 from public.notifications n where n.user_id = s.user_id and n.kind = 'search'
                    and n.ref = s.id and n.created_at > now() - interval '30 minutes');
  return new;
end $$;
drop trigger if exists listings_notify_searches on public.listings;
create trigger listings_notify_searches after insert or update of price, quantity, status on public.listings
  for each row execute function public.notify_searches();

-- =====================================================================
-- Two-step sign-in (Supabase Auth, authenticator app codes). A member who has turned it on must have entered
-- a code in this session (aal2) before making Seller API keys.
-- =====================================================================
create or replace function public.aal_ok() returns boolean
language plpgsql stable security definer set search_path = public as $$
begin
  return coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified');
end $$;
revoke all on function public.aal_ok() from public, anon;
grant execute on function public.aal_ok() to authenticated;

-- Members with two-step sign-in on must enter their code before they can read or change their private data
-- (address, orders, messages, email settings, API keys, blocks, saved searches) or change listings.
-- "restrictive": these come on top of the ordinary rules above.
do $$
declare t text;
begin
  foreach t in array array['addresses', 'orders', 'messages', 'notify_prefs', 'api_keys', 'blocks', 'saved_searches'] loop
    execute format('drop policy if exists "two-step sign-in" on public.%I', t);
    execute format('create policy "two-step sign-in" on public.%I as restrictive for all to authenticated using ((select public.aal_ok())) with check ((select public.aal_ok()))', t);
  end loop;
  foreach t in array array['insert', 'update', 'delete'] loop
    execute format('drop policy if exists "two-step sign-in %s" on public.listings', t);
    execute format('create policy "two-step sign-in %s" on public.listings as restrictive for %s to authenticated %s ((select public.aal_ok()))',
                   t, t, case when t = 'insert' then 'with check' else 'using' end);
  end loop;
end $$;

-- =====================================================================
-- Professional sellers and store pickup
-- A professional seller is one with a business name and VAT number in their invoice details (public.addresses).
-- profiles.pro follows those details by itself; only professional sellers can offer pickup at their store.
-- pickup_info (store address and opening hours) is public, like the rest of the profile.
-- =====================================================================
alter table public.profiles add column if not exists pro boolean not null default false;
alter table public.profiles add column if not exists pickup boolean not null default false;
alter table public.profiles add column if not exists pickup_info text check (pickup_info is null or length(pickup_info) <= 500);
grant update (username, country, bio, country_code, shipping, away, away_until, pickup, pickup_info) on public.profiles to authenticated;

create or replace function public.profile_pro() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.pro := exists (select 1 from public.addresses a where a.user_id = new.id
                     and coalesce(btrim(a.company), '') <> '' and a.vat_id is not null);
  new.pickup_info := nullif(btrim(new.pickup_info), '');
  if new.pickup and not new.pro then
    raise exception 'Store pickup is for professional sellers: add your business name and VAT number to your invoice details first';
  end if;
  if new.pickup and new.pickup_info is null then raise exception 'Write your store address and opening hours'; end if;
  return new;
end $$;
drop trigger if exists profiles_pro on public.profiles;
create trigger profiles_pro before insert or update on public.profiles for each row execute function public.profile_pro();

-- changing the invoice details updates the profile; without them, pickup turns off
create or replace function public.address_pro() returns trigger
language plpgsql security definer set search_path = public as $$
declare uid uuid := coalesce(new.user_id, old.user_id); ok boolean;
begin
  ok := tg_op <> 'DELETE' and coalesce(btrim(new.company), '') <> '' and new.vat_id is not null;
  update public.profiles set pickup = pickup and ok where id = uid;
  return null;
end $$;
drop trigger if exists addresses_pro on public.addresses;
create trigger addresses_pro after insert or update or delete on public.addresses for each row execute function public.address_pro();
update public.profiles set pro = pro;

-- =====================================================================
-- Listing notes, shop events, buying preferences
-- =====================================================================
-- a short note on a listing, shown to buyers in the offers ("tiny scratch on the back")
alter table public.listings add column if not exists note text check (note is null or length(note) <= 200);

-- events at professional sellers' stores: tournaments, release days, trade nights. Public to read.
create table if not exists public.shop_events (
  id bigint generated always as identity primary key,
  seller_id uuid not null references public.profiles(id) on delete cascade,
  title text not null check (length(btrim(title)) between 3 and 100),
  kind text not null default 'tournament' check (kind in ('tournament', 'release', 'trade', 'other')),
  game text check (game in ('yugioh', 'pokemon', 'magic', 'onepiece', 'dbsfw', 'dbsm')),
  starts_at timestamptz not null,
  place text check (place is null or length(place) <= 300),
  details text check (details is null or length(details) <= 1000),
  fee numeric(8,2) check (fee is null or (fee >= 0 and fee <= 1000)),
  seats int check (seats is null or seats between 1 and 1000),
  created_at timestamptz not null default now()
);
create index if not exists shop_events_when on public.shop_events (starts_at);
create index if not exists shop_events_seller on public.shop_events (seller_id, starts_at);
alter table public.shop_events enable row level security;
drop policy if exists "events are public" on public.shop_events;
create policy "events are public" on public.shop_events for select using (true);
drop policy if exists "own events" on public.shop_events;
create policy "own events" on public.shop_events for all to authenticated
  using (seller_id = auth.uid()) with check (seller_id = auth.uid());
do $$
declare t text;
begin
  foreach t in array array['insert', 'update', 'delete'] loop
    execute format('drop policy if exists "two-step sign-in %s" on public.shop_events', t);
    execute format('create policy "two-step sign-in %s" on public.shop_events as restrictive for %s to authenticated %s ((select public.aal_ok()))',
                   t, t, case when t = 'insert' then 'with check' else 'using' end);
  end loop;
end $$;
grant select on public.shop_events to anon, authenticated;
grant insert (seller_id, title, kind, game, starts_at, place, details, fee, seats) on public.shop_events to authenticated;
grant update (title, kind, game, starts_at, place, details, fee, seats) on public.shop_events to authenticated;
grant delete on public.shop_events to authenticated;

create or replace function public.shop_event_ok() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.profiles p where p.id = new.seller_id and p.pro) then
    raise exception 'Events are for professional sellers: add your business name and VAT number to your invoice details first';
  end if;
  new.title := btrim(new.title); new.place := nullif(btrim(new.place), ''); new.details := nullif(btrim(new.details), '');
  if new.starts_at < now() - interval '1 hour' or new.starts_at > now() + interval '1 year' then
    raise exception 'Choose a date within the next year';
  end if;
  if tg_op = 'INSERT' and (select count(*) from public.shop_events e where e.seller_id = new.seller_id and e.starts_at > now()) >= 30 then
    raise exception 'Up to 30 upcoming events per shop';
  end if;
  return new;
end $$;
drop trigger if exists shop_events_ok on public.shop_events;
create trigger shop_events_ok before insert or update on public.shop_events for each row execute function public.shop_event_ok();

-- what a buyer usually wants in the offers: lowest condition, card languages, seller countries. Private.
create table if not exists public.buy_prefs (
  user_id uuid primary key references auth.users(id) on delete cascade,
  prefs jsonb not null default '{}' check (jsonb_typeof(prefs) = 'object' and length(prefs::text) <= 2000),
  updated_at timestamptz not null default now()
);
alter table public.buy_prefs enable row level security;
drop policy if exists "own buying preferences" on public.buy_prefs;
create policy "own buying preferences" on public.buy_prefs for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.buy_prefs from anon;
grant select, insert, update, delete on public.buy_prefs to authenticated;
drop trigger if exists buy_prefs_touch on public.buy_prefs;
create trigger buy_prefs_touch before update on public.buy_prefs for each row execute function public.touch();

-- ---------- More games: Dragon Ball Super Fusion World (dbsfw) and Masters (dbsm) ----------
-- The tables above list the games in a check; a database made before this keeps the old check, so it is replaced.
do $$
declare t text;
begin
  foreach t in array array['listings', 'wishlist', 'saved_searches', 'shop_events'] loop
    execute format('alter table public.%I drop constraint if exists %I', t, t || '_game_check');
    execute format('alter table public.%I add constraint %I check (game in (''yugioh'', ''pokemon'', ''magic'', ''onepiece'', ''dbsfw'', ''dbsm''))', t, t || '_game_check');
  end loop;
end $$;

-- Generated by tools/build_shipping.py from data/shipping.json. Do not edit by hand.
-- Run in the Supabase SQL editor after schema.sql, and again whenever the presets change.
insert into public.shipping_data (id, data) values (true, $ship${"version":1,"checked":"2026-12-14","about":"Postal presets for sellers. Prices are the single-item counter prices from each postal operator's own price list, read on the date in 'checked'. Each method lists weight/thickness steps as [max grams, max thickness in mm, price]. A seller can switch any method off, add their own, or set a handling fee. Countries without a preset here use only the seller's own methods.","eu":["AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","HU","IE","IT","LV","LT","LU","MT","NL","PL","PT","RO","SK","SI","ES","SE"],"europe":["GB","CH","NO","IS","LI","AD","MC","SM","VA","RS","BA","ME","MK","AL","UA","MD","TR"],"world":["US","CA","JP","AU","NZ","XX"],"names":{"AT":"Austria","BE":"Belgium","BG":"Bulgaria","HR":"Croatia","CY":"Cyprus","CZ":"Czechia","DK":"Denmark","EE":"Estonia","FI":"Finland","FR":"France","DE":"Germany","GR":"Greece","HU":"Hungary","IE":"Ireland","IT":"Italy","LV":"Latvia","LT":"Lithuania","LU":"Luxembourg","MT":"Malta","NL":"Netherlands","PL":"Poland","PT":"Portugal","RO":"Romania","SK":"Slovakia","SI":"Slovenia","ES":"Spain","SE":"Sweden","GB":"United Kingdom","CH":"Switzerland","NO":"Norway","IS":"Iceland","LI":"Liechtenstein","AD":"Andorra","MC":"Monaco","SM":"San Marino","VA":"Vatican City","RS":"Serbia","BA":"Bosnia and Herzegovina","ME":"Montenegro","MK":"North Macedonia","AL":"Albania","UA":"Ukraine","MD":"Moldova","TR":"Türkiye","US":"United States","CA":"Canada","JP":"Japan","AU":"Australia","NZ":"New Zealand","XX":"Another country"},"packaging":{"note":"Estimated parcel for N cards: grams = base + per_card × N; thickness from the first band that holds N cards.","per_card_g":2,"bands":[[3,8,5],[12,25,10],[40,40,20],[100,80,30],[300,150,50],[1000,300,100]]},"fx":{"PLN":null,"note":"EUR per 1 PLN. Not set yet: Polish presets stay off until a dated rate is added here."},"untracked_max_default":25,"countries":{"DE":{"operator":"Deutsche Post / DHL","currency":"EUR","valid_from":"2026-01-01","sources":["https://www.deutschepost.de/de/b/briefe-in-deutschland.html","https://www.deutschepost.de/dam/jcr:c0eb1285-9a22-40b2-8c51-3f70c1a897be/dp-leistungen-und-preise-092026.pdf (Stand 01.09.2026)"],"notes":"Brief International may carry documents only (no goods), so cards going abroad travel as DHL Päckchen or Paket. Deutsche Post has announced new domestic prices from 1 January 2027; they are not included yet.","methods":[{"id":"de_brief","name":"Brief (Standard, Kompakt, Groß, Maxi)","zones":["domestic"],"tracked":false,"steps":[[20,5,0.95],[50,10,1.1],[500,20,1.8],[1000,50,2.9]]},{"id":"de_einwurf","name":"Brief + Einschreiben Einwurf","zones":["domestic"],"tracked":true,"steps":[[20,5,3.3],[50,10,3.45],[500,20,4.15],[1000,50,5.25]]},{"id":"de_paeckchen_s","name":"DHL Päckchen S","zones":["domestic"],"tracked":false,"steps":[[2000,100,4.19]]},{"id":"de_paket","name":"DHL Paket","zones":["domestic"],"tracked":true,"steps":[[5000,600,7.69]]},{"id":"de_paeckchen_eu","name":"DHL Päckchen M International","zones":["eu"],"tracked":false,"steps":[[2000,150,11.99]]},{"id":"de_paket_eu","name":"DHL Paket International","zones":["eu"],"tracked":true,"steps":[[5000,600,20.49]]}]},"AT":{"operator":"Österreichische Post","currency":"EUR","valid_from":"2026-01-01","sources":["https://assets.post.at/-/media/Dokumente/De/Produktblaetter-Folder-Infoblaetter/Folder_Brief_und_Paeckchen_01012026.pdf"],"notes":"International Einschreiben with goods is possible only to some destinations (post.at/laenderinformationen).","methods":[{"id":"at_brief","name":"Brief S / M","zones":["domestic"],"tracked":false,"steps":[[20,5,1.0],[75,5,1.55]]},{"id":"at_paeckchen","name":"Päckchen S / M","zones":["domestic"],"tracked":false,"steps":[[2000,30,3.1],[2000,300,4.65]]},{"id":"at_einschreiben_einfach","name":"Brief / Päckchen S + Einschreiben Einfach","zones":["domestic"],"tracked":true,"steps":[[20,5,3.5],[75,5,4.05],[2000,30,5.6]]},{"id":"at_prio_eu","name":"Brief International PRIO","zones":["eu","europe"],"tracked":false,"steps":[[20,5,1.45],[75,5,2.4],[2000,30,8.45],[2000,300,13.3]]},{"id":"at_eco_eu","name":"Brief International ECO","zones":["eu","europe"],"tracked":false,"steps":[[20,5,1.25],[75,5,2.0],[2000,30,6.7],[2000,300,10.2]]},{"id":"at_prio_world","name":"Brief International PRIO","zones":["world"],"tracked":false,"steps":[[20,5,2.2],[75,5,3.0],[2000,30,15.45],[2000,300,24.95]]},{"id":"at_eco_world","name":"Brief International ECO","zones":["world"],"tracked":false,"steps":[[20,5,2.0],[75,5,2.8],[2000,30,11.35],[2000,300,22.5]]},{"id":"at_prio_einschreiben_eu","name":"Brief International PRIO + Einschreiben","zones":["eu","europe"],"tracked":true,"note":"Goods by Einschreiben only to some countries","steps":[[20,5,5.4],[75,5,6.35],[2000,30,12.4],[2000,300,17.25]]}]},"BE":{"operator":"bpost","currency":"EUR","valid_from":"2026-01-01","sources":["https://www.bpost.be/sites/default/files/pricing/2026/Praktische_gids_voor_particuliere_zendingen_2026_DE.pdf","https://www.bpost.be/sites/default/files/pricing/2026/Leaflet_Pricing_A3_2026_FR.pdf"],"notes":"From 2026, registered letters (domestic and international) may carry documents only. Letters thicker than 30 mm count as parcels. Prices are the single-stamp / counter prices.","methods":[{"id":"be_nonprior","name":"Lettre Non Prior","zones":["domestic"],"tracked":false,"steps":[[50,5,1.63],[100,30,3.26],[350,30,4.89],[1000,30,8.15],[2000,30,11.41]]},{"id":"be_prior","name":"Lettre Prior","zones":["domestic"],"tracked":false,"steps":[[50,5,2.52],[100,30,5.04],[350,30,7.56],[1000,30,12.6],[2000,30,17.64]]},{"id":"be_colis","name":"Colis Standard (to an address)","zones":["domestic"],"tracked":true,"steps":[[2000,600,8.6],[5000,600,11.5]]},{"id":"be_lettre_europe","name":"Lettre Europe","zones":["eu","europe"],"tracked":false,"steps":[[50,5,3.07],[100,30,9.21],[350,30,15.35],[1000,30,21.49],[2000,30,27.63]]},{"id":"be_lettre_world","name":"Lettre Reste du monde","zones":["world"],"tracked":false,"steps":[[50,5,3.29]]},{"id":"be_economy_z1","name":"Colis Economy","zones":["DE","FR","LU","NL"],"tracked":false,"min_mm":31,"steps":[[2000,600,11.6]]},{"id":"be_economy_z2","name":"Colis Economy","zones":["eu","MC"],"tracked":false,"min_mm":31,"steps":[[2000,600,13.75]]},{"id":"be_economy_z3","name":"Colis Economy","zones":["europe"],"except":["MC"],"tracked":false,"min_mm":31,"steps":[[2000,600,17.7]]},{"id":"be_standard_z1","name":"Colis Standard International","zones":["DE","FR","LU","NL"],"tracked":true,"steps":[[5000,600,18.1]]},{"id":"be_standard_z2","name":"Colis Standard International","zones":["eu","MC"],"tracked":true,"steps":[[5000,600,36.2]]},{"id":"be_standard_z3","name":"Colis Standard International","zones":["europe"],"except":["MC"],"tracked":true,"steps":[[5000,600,38.8]]}]},"IT":{"operator":"Poste Italiane","currency":"EUR","valid_from":"2026-05-01","sources":["https://www.media.poste.it/93dc336c-6a17-4111-ac4c-81a8b074489e/web/prodotti-servizio-universale-listino (Ed. Maggio 2026)"],"notes":"International zone 1 is Europe and the Mediterranean basin; 'world' uses zone 2 (Africa, Asia, Americas) and leaves out Oceania (zone 3).","methods":[{"id":"it_posta4","name":"Posta Ordinaria (posta4)","zones":["domestic"],"tracked":false,"steps":[[20,5,1.3],[50,5,2.9],[50,25,2.9],[100,25,2.95],[250,25,4.25],[350,25,5.4],[1000,25,5.85],[2000,25,7.05],[20,50,3.25],[50,50,3.35],[100,50,4.2],[250,50,5.65],[350,50,6.55],[1000,50,6.95],[2000,50,7.6]]},{"id":"it_raccomandata","name":"Posta Raccomandata","zones":["domestic"],"tracked":true,"steps":[[20,25,6.0],[50,25,7.75],[100,25,8.35],[250,25,9.0],[350,25,10.05],[1000,25,12.3],[2000,25,16.45],[20,50,7.75],[50,50,8.35],[100,50,9.0],[250,50,10.05],[350,50,12.3],[1000,50,16.45],[2000,50,16.45]]},{"id":"it_postamail_z1","name":"Postamail Internazionale","zones":["eu","europe"],"tracked":false,"steps":[[20,5,1.35],[50,20,3.3],[100,20,4.35],[250,20,6.35],[350,20,7.25],[350,300,7.55],[1000,300,9.15],[2000,300,14.5]]},{"id":"it_postamail_z2","name":"Postamail Internazionale","zones":["world"],"except":["AU","NZ"],"tracked":false,"steps":[[20,5,2.55],[50,20,4.15],[100,20,5.15],[250,20,9.25],[350,20,9.65],[350,300,10.75],[1000,300,14.5],[2000,300,24.75]]},{"id":"it_raccomandata_z1","name":"Posta Raccomandata Internazionale","zones":["eu","europe"],"tracked":true,"steps":[[20,5,7.65],[50,300,10.2],[100,300,11.35],[250,300,13.7],[350,300,15.35],[1000,300,20.8],[2000,300,30.6]]},{"id":"it_raccomandata_z2","name":"Posta Raccomandata Internazionale","zones":["world"],"except":["AU","NZ"],"tracked":true,"steps":[[20,5,9.05],[50,300,11.65],[100,300,12.9],[250,300,17.75],[350,300,20.05],[1000,300,28.9],[2000,300,43.3]]}]},"ES":{"operator":"Correos","currency":"EUR","valid_from":"2026-01-01","sources":["https://www.correos.es/content/dam/correos/documentos/atc/tarifas/2026/Tarifas_Correos_2026_Peninsula_y_Baleares.pdf"],"notes":"Prices for senders in the Peninsula and the Balearic Islands. International registered letters are for documents only. Paq Ligero prices are for deliveries within the Peninsula and Andorra. The price list sets no thickness limit for letters over 20 g; 300 mm is used here so that only the weight decides.","methods":[{"id":"es_carta","name":"Carta ordinaria","zones":["domestic"],"tracked":false,"steps":[[20,5,0.96],[50,300,1.15],[100,300,1.75],[500,300,3.7],[1000,300,6.9],[2000,300,7.45]]},{"id":"es_certificada","name":"Carta certificada","zones":["domestic"],"tracked":true,"steps":[[20,5,5.74],[50,300,5.93],[100,300,6.53],[500,300,8.48],[1000,300,11.68],[2000,300,12.23]]},{"id":"es_paq_ligero","name":"Paq Ligero","zones":["domestic"],"tracked":true,"steps":[[250,600,6.06],[500,600,7.56],[1000,600,10.61],[2000,600,12.64]]},{"id":"es_carta_z1","name":"Carta internacional","zones":["eu","europe"],"except":["AL","BA","CY","MT","MD"],"tracked":false,"steps":[[20,5,2.0],[50,300,2.3],[100,300,3.1],[500,300,7.4],[1000,300,14.0],[2000,300,22.1]]},{"id":"es_carta_z2","name":"Carta internacional","zones":["eu","europe","world"],"except":["AU","CA","US","JP","NZ"],"tracked":false,"steps":[[20,5,2.1],[50,300,2.6],[100,300,4.3],[500,300,11.08],[1000,300,22.3],[2000,300,38.4]]},{"id":"es_carta_z3","name":"Carta internacional","zones":["AU","CA","US","JP","NZ"],"tracked":false,"steps":[[20,5,2.65],[50,300,3.0],[100,300,5.0],[500,300,11.08],[1000,300,22.3],[2000,300,38.4]]}]},"PT":{"operator":"CTT","currency":"EUR","valid_from":"2026-02-03","sources":["https://www.ctt.pt/application/themes/pdfs/tarifario_2026_MSV4_16_01.pdf (Preços 2026, 3 de fevereiro de 2026)"],"notes":"Normalised and non-normalised letters are for documents only; cards travel as 'pacote postal'. International registered mail is for documents only, so there is no tracked preset for abroad. The price list sets no thickness limit for 'pacote postal'; 300 mm is used here so that only the weight decides.","methods":[{"id":"pt_normal","name":"Correio Normal – pacote postal","zones":["domestic"],"tracked":false,"steps":[[100,300,1.58],[500,300,2.34],[2000,300,5.55]]},{"id":"pt_azul","name":"Correio Azul – pacote postal","zones":["domestic"],"tracked":false,"steps":[[100,300,2.1],[500,300,3.9],[2000,300,7.8]]},{"id":"pt_registado","name":"Correio Registado – pacote postal","zones":["domestic"],"tracked":true,"steps":[[100,300,4.6],[500,300,5.4],[2000,300,8.93]]},{"id":"pt_normal_europe","name":"Correio Normal Internacional – pacote postal","zones":["eu","europe"],"tracked":false,"steps":[[100,300,2.65],[250,300,4.25],[500,300,7.05],[1000,300,10.85],[2000,300,18.47]]},{"id":"pt_normal_world","name":"Correio Normal Internacional – pacote postal","zones":["world"],"except":["US"],"tracked":false,"steps":[[100,300,3.55],[250,300,5.9],[500,300,10.75],[1000,300,19.7],[2000,300,32.3]]},{"id":"pt_azul_europe","name":"Correio Azul Internacional – pacote postal","zones":["eu","europe"],"tracked":false,"steps":[[100,300,5.8],[250,300,7.55],[500,300,9.8],[1000,300,13.2],[2000,300,21.2]]}]},"PL":{"operator":"Poczta Polska","currency":"PLN","valid_from":"2025-03-01","sources":["https://cennik.poczta-polska.pl/plik,1/cennik_uslug_powszechnych_w_obrocie_krajowym_i_zagranicznym_01032025.pdf (still the current list on cennik.poczta-polska.pl on the checked date)"],"notes":"Prices in złoty. They are converted with the PLN rate in 'fx'; until that is set, these presets are not offered.","methods":[{"id":"pl_list_eko","name":"List ekonomiczny","zones":["domestic"],"tracked":false,"steps":[[500,20,4.9],[1000,20,5.6],[2000,300,8.2]]},{"id":"pl_list_prio","name":"List priorytetowy","zones":["domestic"],"tracked":false,"steps":[[500,20,5.8],[1000,20,6.4],[2000,300,9.0]]},{"id":"pl_polecony","name":"Przesyłka polecona ekonomiczna","zones":["domestic"],"tracked":true,"steps":[[500,20,7.8],[1000,20,8.3],[2000,300,15.6]]},{"id":"pl_list_a","name":"List priorytetowy zagraniczny (strefa A)","zones":["eu","europe"],"tracked":false,"steps":[[50,300,10.0],[100,300,13.5],[350,300,15.0],[500,300,18.5],[1000,300,33.0],[2000,300,60.0]]},{"id":"pl_list_b","name":"List priorytetowy zagraniczny (strefa B)","zones":["US","CA"],"tracked":false,"steps":[[50,300,11.0],[100,300,14.5],[350,300,16.0],[500,300,22.5],[1000,300,41.0],[2000,300,80.0]]},{"id":"pl_polecony_a","name":"Polecony priorytetowy zagraniczny (strefa A)","zones":["eu","europe"],"tracked":true,"steps":[[50,300,22.0],[100,300,24.0],[350,300,26.0],[500,300,28.0],[1000,300,38.0],[2000,300,64.2]]}]}},"missing":{"FR":"La Poste's price pages refused automated reading on the checked date.","NL":"PostNL's price pages did not answer on the checked date.","GR":"ELTA's current price lists are on media.elta.gr, which this build could not reach."}}$ship$::jsonb)
on conflict (id) do update set data = excluded.data, updated_at = now();

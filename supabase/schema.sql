-- Binderhouse database schema for Supabase.
-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to run again: it drops and recreates only Binderhouse's own functions and policies.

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
  game text not null check (game in ('yugioh', 'pokemon', 'magic', 'onepiece')),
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
create index if not exists listings_seller on public.listings (seller_id);

-- ---------- wishlist: private to each account ----------
create table if not exists public.wishlist (
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  game text not null check (game in ('yugioh', 'pokemon', 'magic', 'onepiece')),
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
  using (status = 'active' or seller_id = auth.uid());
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
grant update (username, country, bio) on public.profiles to authenticated;
revoke insert, update, delete on public.orders from anon, authenticated;

-- ---------- buying: checks and takes stock in one locked step ----------
create or replace function public.buy_listing(p_listing bigint, p_qty int)
returns public.orders language plpgsql security definer set search_path = public as $$
declare
  l public.listings;
  o public.orders;
begin
  if auth.uid() is null then raise exception 'Sign in to buy'; end if;
  if p_qty is null or p_qty < 1 then raise exception 'Quantity must be 1 or more'; end if;
  select * into l from public.listings where id = p_listing for update;
  if not found or l.status <> 'active' then raise exception 'This listing is no longer for sale'; end if;
  if l.seller_id = auth.uid() then raise exception 'You cannot buy your own listing'; end if;
  if l.quantity < p_qty then raise exception 'Only % left', l.quantity; end if;
  update public.listings set quantity = quantity - p_qty where id = l.id;
  insert into public.orders (buyer_id, seller_id, listing_id, game, card_key, card_name, set_code, set_name,
    number, version, condition, language, foil, unit_price, quantity, total)
  values (auth.uid(), l.seller_id, l.id, l.game, l.card_key, l.card_name, l.set_code, l.set_name,
    l.number, l.version, l.condition, l.language, l.foil, l.price, p_qty, l.price * p_qty)
  returning * into o;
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
  else
    raise exception 'This order cannot change from % to %', o.status, p_status using errcode = 'BH409';
  end if;
  update public.orders set status = p_status where id = o.id returning * into o;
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
           price, quantity, status, created_at, updated_at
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
                                 condition, language, foil, price, quantity)
    select p_user, r.game, r.card_key, r.card_name, r.set_code, r.set_name, r.number, nullif(r.version, ''),
           coalesce(r.condition, 'NM'), upper(coalesce(r.language, 'EN')), coalesce(r.foil, false), r.price, r.quantity
    from jsonb_to_recordset(p_items) as r(game text, card_key text, card_name text, set_code text, set_name text,
      number text, version text, condition text, language text, foil boolean, price numeric, quantity int)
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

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
create or replace function public.set_order_status(p_order bigint, p_status text)
returns public.orders language plpgsql security definer set search_path = public as $$
declare
  o public.orders;
  me uuid := auth.uid();
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into o from public.orders where id = p_order for update;
  if not found or (me <> o.buyer_id and me <> o.seller_id) then raise exception 'Order not found'; end if;
  if p_status = 'shipped' and me = o.seller_id and o.status = 'placed' then null;
  elsif p_status = 'received' and me = o.buyer_id and o.status = 'shipped' then null;
  elsif p_status = 'cancelled' and o.status = 'placed' then
    update public.listings set quantity = quantity + o.quantity where id = o.listing_id;
  else
    raise exception 'This order cannot change from % to %', o.status, p_status;
  end if;
  update public.orders set status = p_status where id = o.id returning * into o;
  return o;
end $$;

revoke all on function public.buy_listing(bigint, int) from public, anon;
revoke all on function public.set_order_status(bigint, text) from public, anon;
grant execute on function public.buy_listing(bigint, int) to authenticated;
grant execute on function public.set_order_status(bigint, text) to authenticated;

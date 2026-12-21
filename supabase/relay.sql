-- Apply after schema.sql. All writes and reads go through relay().
begin;
create table if not exists public.relay_stock (
 owner uuid references public.profiles(id) on delete cascade, card text, qty integer not null check(qty between 1 and 999),
 primary key(owner,card)
);
create index if not exists relay_card on public.relay_stock(card);
create table if not exists public.relay_requests (
 id bigint generated always as identity primary key,
 buyer uuid not null references public.profiles(id) on delete cascade,
 items jsonb not null, remaining jsonb not null, budget integer not null check(budget between 2 and 10000000),
 whole boolean not null, broadcast boolean not null, closed boolean default false,
 created timestamptz not null default now(), expires timestamptz not null default now()+interval '14 days'
);
alter table public.relay_requests add column if not exists preferences text not null default '' check(length(preferences)<=500);
create table if not exists public.relay_quotes (
 id bigint generated always as identity primary key,
 request bigint not null references public.relay_requests(id) on delete cascade,
 seller uuid not null references public.profiles(id) on delete cascade,
 items jsonb not null, price integer not null check(price between 2 and 10000000),
 details text not null check(length(details) between 2 and 180),
 turn uuid not null, revision int not null default 1,
 state text not null default 'pending' check(state in ('pending','agreed','closed')),
 updated timestamptz default now()
);
create unique index if not exists relay_pending on public.relay_quotes(request,seller) where state='pending';
alter table public.relay_stock enable row level security;
alter table public.relay_requests enable row level security;
alter table public.relay_quotes enable row level security;
revoke all on public.relay_stock,public.relay_requests,public.relay_quotes from public,anon,authenticated;

create or replace function public.relay(p_action text,p jsonb default '{}') returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare
 me uuid:=auth.uid(); cards jsonb:=p->'items'; r relay_requests; q relay_quotes;
 target uuid; prefs text:=''; cents int:=(p->>'price')::int; stock jsonb; msg text; rid bigint:=(p->>'id')::bigint;
begin
 if me is null then raise exception 'Sign in first'; end if;
 if p_action='traid_request' then
   -- Separate action: old deployments must fail rather than silently discard preferences.
   if not public.aal_ok() then raise exception 'Complete two-step sign-in first'; end if;
   if jsonb_typeof(cards) is distinct from 'object' then raise exception 'Invalid card list'; end if;
   if (select count(*) from jsonb_each(cards))<>1 then raise exception 'TrAId expects one card'; end if;
   prefs:=trim(coalesce(p->>'preferences',''));
   if length(prefs) not between 1 and 500 then raise exception 'Invalid preferences'; end if;
   p_action:='request';
   p:=p||'{"whole":false,"broadcast":false}'::jsonb;
 end if;
 if p_action='board' then
   select coalesce(jsonb_object_agg(card,qty),'{}') into stock from relay_stock where owner=me;
   return jsonb_build_object('discord',exists(select 1 from pg_trigger where tgrelid='public.relay_requests'::regclass and tgname='relay_share' and tgenabled<>'D'),'stock',stock,'available',(
    select coalesce(jsonb_object_agg(card,qty),'{}') from (
     select card,max(qty) qty from (
       select card,qty from relay_stock where owner=me
       union all select card_name,sum(quantity) from listings where seller_id=me and game='yugioh' and status='active' and quantity>0 group by card_name
     ) combined group by card
    ) inventory
   ),'requests',(
    select coalesce(jsonb_agg(entry order by priority desc, created desc),'[]') from (
      select a.created,a.id=rid as priority,jsonb_build_object('id',a.id,'mine',a.buyer=me,'items',a.items,
       'remaining',a.remaining,'budget',a.budget,'preferences',a.preferences,'whole',a.whole,'expires',a.expires,
       'closed',a.closed or a.expires<=now(),'quotes',(
        select coalesce(jsonb_agg(jsonb_build_object('id',b.id,'mine',me=b.seller,'turn',me=b.turn,'price',b.price,
         'state',b.state,'revision',b.revision,'items',b.items,'details',b.details,'seller',pr.username) order by b.updated desc),'[]')
        from relay_quotes b join profiles pr on pr.id=b.seller where b.request=a.id and me in(a.buyer,b.seller)
         and not blocked_between(a.buyer,b.seller)
       )) entry from relay_requests a where not blocked_between(me,a.buyer) and
       (a.buyer=me or exists(select 1 from relay_quotes b where b.request=a.id and b.seller=me)
         or (not a.closed and a.expires>now() and a.remaining<>'{}'))
       order by (a.id=rid) desc nulls last,a.created desc limit 100 offset least(100000,greatest(0,(p->>'offset')::int))
    ) feed
   ));
 end if;
 perform pg_advisory_xact_lock(hashtext('relay:'||me::text));
 if p_action in ('stock','request','quote') then
   if jsonb_typeof(cards) is distinct from 'object' or (cards='{}' and p_action<>'stock') or
    (select count(*) from jsonb_each(cards))>(case when p_action='stock' then 2000 else 120 end)
    or exists(select from jsonb_each(cards) where length(key) not between 1 and 200 or key<>trim(key)
      or key ~ '[[:cntrl:]]' or jsonb_typeof(value)<>'number' or value::text !~ '^[1-9][0-9]{0,2}$')
   then raise exception 'Invalid card list'; end if;
 end if;
 if p_action='stock' then
   delete from relay_stock where owner=me;
   insert into relay_stock select me,key,value::int from jsonb_each_text(cards);
   return '{}';
 end if;
 if p_action='request' then
   if (select count(*) from relay_requests where buyer=me and created>now()-interval '1 day')>=5 then raise exception 'Daily request limit reached'; end if;
   insert into relay_requests(buyer,items,remaining,budget,whole,broadcast,preferences)
   values(me,cards,cards,cents,coalesce((p->>'whole')::boolean,false),coalesce((p->>'broadcast')::boolean,false),prefs) returning * into r;
   insert into notifications(user_id,kind,ref,title,body,link)
    select owner,'relay',r.id,'Card Relay · Buyer looking for your cards',
     left(string_agg(card,' · ' order by card),120)||' · Full request €'||(cents/100.0)::numeric(10,2),'#relay/'||r.id
    from (
     select owner,card from relay_stock where cards ? card
     union select seller_id,card_name from listings where game='yugioh' and status='active' and quantity>0 and cards ? card_name
    ) matches where owner<>me and not blocked_between(me,owner) and not seller_away(owner) group by owner;
   return jsonb_build_object('id',r.id);
 end if;
 select * into r from relay_requests where id=rid for update;
 if not found or blocked_between(me,r.buyer) or r.closed or r.expires<=now() or r.remaining='{}'
 then raise exception 'Request unavailable'; end if;
 if p_action='close' and r.buyer=me then
   update relay_requests set closed=true where id=r.id;
   update relay_quotes set state='closed' where request=r.id and state='pending';
   return '{}';
 elsif p_action='quote' and me<>r.buyer then
   if (r.whole and cards<>r.remaining) or exists(select from jsonb_each_text(cards) where value::int>coalesce((r.remaining->>key)::int,0))
    then raise exception 'Check remaining quantities'; end if;
   if (select count(*) from relay_quotes where request=r.id and seller=me)>=10 then raise exception 'Quote limit reached'; end if;
   insert into relay_quotes(request,seller,items,price,details,turn) values(r.id,me,cards,cents,trim(p->>'details'),r.buyer) returning * into q;
   target:=r.buyer; msg:='New offer';
 else
   select * into q from relay_quotes where request=r.id and id=(p->>'quote')::bigint and state='pending'
     and me in(seller,r.buyer) and revision=(p->>'revision')::int for update;
   if not found or blocked_between(q.seller,r.buyer) or (q.turn<>me and p_action<>'decline')
   then raise exception 'Offer changed or unavailable'; end if;
   target:=case when me=r.buyer then q.seller else r.buyer end;
   if p_action='counter' and q.revision<20 then
     update relay_quotes set turn=target,price=cents,revision=revision+1,updated=now() where id=q.id returning * into q;
     msg:='Counteroffer';
   elsif p_action='accept' then
     select coalesce(jsonb_object_agg(key,n),'{}') into cards from (
      select key,value::int-coalesce((q.items->>key)::int,0) n from jsonb_each_text(r.remaining)
     ) diff where n>0;
     update relay_quotes set state='agreed',updated=now() where id=q.id;
     update relay_requests set remaining=cards where id=r.id;
     update relay_quotes b set state='closed' where request=r.id and state='pending' and
       exists(select from jsonb_each_text(b.items) where value::int>coalesce((cards->>key)::int,0));
     msg:='Offer agreed · arrange checkout';
   elsif p_action='decline' then
     update relay_quotes set state='closed' where id=q.id;
     msg:='Offer closed';
   else raise exception 'Action unavailable'; end if;
 end if;
 insert into notifications(user_id,kind,ref,title,body,link)
 values(target,'relay',r.id,'Card Relay · '||msg,'€'||(q.price/100.0)::numeric(10,2)||' · '||left((select string_agg(key,', ') from jsonb_each(q.items)),110),'#relay/'||r.id);
 return '{}';
end $$;
revoke all on function public.relay(text,jsonb) from public,anon;
grant execute on function public.relay(text,jsonb) to authenticated;

create index if not exists relay_open_cards on public.relay_requests using gin(remaining)
 where not closed;
create or replace function public.traid_match_listing() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if new.game<>'yugioh' or new.status<>'active' or new.quantity<=0 or seller_away(new.seller_id)
 then return new; end if;
 -- Notify buyers of newly listed matching cards. Seller offers remain opt-in.
 insert into notifications(user_id,kind,ref,title,body,link)
 select r.buyer,'relay',r.id,'TrAId · New matching listing',
   left(new.card_name,200)||' · '||new.quantity||' copies listed. Review the printing and price.',
   '#relay/'||r.id
 from relay_requests r
 where not r.closed and r.expires>now() and r.remaining ? new.card_name
   and r.buyer<>new.seller_id and not blocked_between(r.buyer,new.seller_id)
   and not exists(select 1 from notifications n where n.user_id=r.buyer and n.kind='relay'
      and n.ref=r.id and n.title='TrAId · New matching listing' and n.created_at>now()-interval '1 day')
 order by r.created desc limit 100;
 insert into notifications(user_id,kind,ref,title,body,link)
 select new.seller_id,'relay',r.id,'Card Relay · Buyer looking for your cards',
   left(new.card_name,200)||' · '||(r.remaining->>new.card_name)||' wanted. Make an offer if you can supply them.',
   '#relay/'||r.id
 from relay_requests r
 where not r.closed and r.expires>now() and r.remaining ? new.card_name
   and r.buyer<>new.seller_id and not blocked_between(r.buyer,new.seller_id)
   and not exists(select 1 from notifications n where n.user_id=new.seller_id and n.kind='relay'
      and n.ref=r.id and n.title='Card Relay · Buyer looking for your cards' and n.created_at>now()-interval '1 day')
 order by r.created desc limit 100;
 return new;
end $$;
revoke all on function public.traid_match_listing() from public,anon,authenticated;
drop trigger if exists traid_match_listing on public.listings;
create trigger traid_match_listing after insert on public.listings
 for each row execute function public.traid_match_listing();
commit;

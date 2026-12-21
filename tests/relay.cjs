const {PGlite}=require('@electric-sql/pglite'), fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{
 const db=new PGlite()
 await db.exec(`create role anon;create role authenticated;create schema auth;
 create function auth.uid() returns uuid language sql as $$select current_setting('app.uid')::uuid$$;
 create table profiles(id uuid primary key,username text);
 create table listings(seller_id uuid,game text,card_name text,status text,quantity int);
 create table notifications(user_id uuid,kind text,ref bigint,title text,body text,link text,created_at timestamptz not null default now());
 create function blocked_between(uuid,uuid) returns boolean language sql as $$select false$$;
 create function seller_away(uuid) returns boolean language sql as $$select false$$;
 create function aal_ok() returns boolean language sql as $$select current_setting('app.aal',true) is distinct from 'blocked'$$;`)
 await db.exec(fs.readFileSync('supabase/relay.sql','utf8'))
 await db.exec(`create schema net; create schema vault;
 create table vault.decrypted_secrets(name text,decrypted_secret text);
 insert into vault.decrypted_secrets values ('relay_discord_webhook','https://discord.com/api/webhooks/123/test'),('relay_site_url','https://example.test');
 create table queued(payload jsonb);
 create function net.http_post(url text,body jsonb) returns void language sql as $$insert into public.queued values(body)$$;`)
 await db.exec(fs.readFileSync('supabase/relay_discord.sql','utf8'))
 const id=i=>'00000000-0000-0000-0000-00000000000'+i
 for(let i=1;i<=3;i++)await db.query('insert into profiles values($1,$2)',[id(i),'user'+i])
 await db.query("insert into listings values($1,'yugioh','Gazelle','active',1)",[id(3)])
 await db.exec("set role authenticated")
 async function call(i,action,p={}){
   await db.exec("set app.uid='"+id(i)+"'")
   return (await db.query('select relay($1,$2) value',[action,JSON.stringify(p)])).rows[0].value
 }
 await call(2,'stock',{items:{Gazelle:2}})
 const {id:rid}=await call(1,'request',{items:{Gazelle:2,Spinny:1},price:2500})
 await db.exec('reset role')
 assert.equal((await db.query('select * from notifications')).rows.length,2)
 await db.exec('set role authenticated')
 const offer={id:rid,items:{Gazelle:2},price:800,details:'NM English'}
 await assert.rejects(call(1,'quote',offer))
 await call(2,'quote',offer)
 assert.equal((await call(3,'board')).requests[0].quotes.length,0)
 await call(3,'quote',offer)
 const reply={id:rid,quote:1,revision:1,price:700}
 await assert.rejects(call(3,'accept',reply))
 await call(1,'counter',reply)
 await assert.rejects(call(2,'accept',reply))
 await call(2,'accept',{...reply,revision:2})
 const r=(await call(1,'board')).requests[0]
 assert.deepEqual(r.remaining,{Spinny:1})
 assert.equal(r.quotes.find(q=>q.id===2).state,'closed')
 await assert.rejects(call(3,'quote',offer))
 await call(1,'close',{id:rid})
 await call(1,'request',{items:{Spinny:1},price:300,whole:true,broadcast:true})
 await assert.rejects(call(2,'quote',{...offer,id:2}))
 await db.exec('reset role')
 const messages=(await db.query('select * from queued')).rows
 assert.equal(messages.length,1)
 assert.deepEqual(messages[0].payload.allowed_mentions.parse,[])
 assert.match(messages[0].payload.content,/#relay\/2/)
 await db.exec('set role authenticated')
 await db.exec("set app.aal='blocked'")
 await assert.rejects(call(1,'traid_request',{items:{Gazelle:3},price:300,preferences:'Any printing · NM · EN'}),/two-step/)
 await db.exec("set app.aal='allowed'")
 await assert.rejects(call(1,'traid_request',{items:{Gazelle:1,Spinny:1},price:300,preferences:'Any printing'}))
 await assert.rejects(call(1,'traid_request',{items:{Gazelle:1},price:300}))
 const tr=await call(1,'traid_request',{items:{Gazelle:3},price:300,preferences:'Any printing · NM · EN',broadcast:true})
 const rr=(await call(2,'board')).requests.find(r=>r.id===tr.id)
 assert.deepEqual(rr.items,{Gazelle:3})
 assert.equal(rr.preferences,'Any printing · NM · EN')
 await db.exec('reset role')
 assert.equal((await db.query('select * from queued')).rows.length,1)
 await db.query("insert into listings values($1,'yugioh','Gazelle','active',1),($1,'yugioh','Gazelle','active',2)",[id(3)])
 assert.equal((await db.query("select * from notifications where title='TrAId · New matching listing' and ref=$1",[tr.id])).rows.length,1)
 await db.query("insert into profiles values($1,'user4')",[id(4)])
 await db.query("insert into listings values($1,'yugioh','Gazelle','active',1),($1,'yugioh','Gazelle','active',2)",[id(4)])
 assert.equal((await db.query("select * from notifications where title='Card Relay · Buyer looking for your cards' and ref=$1 and user_id=$2",[tr.id,id(4)])).rows.length,1)
 await db.close()
 console.log('Relay SQL checks passed')
})().catch(e=>{console.error(e.message,e.position,e.where,e.query?.slice(+e.position-60,+e.position+80));process.exit(1)})

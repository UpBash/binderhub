window.createRelay=function({$,esc,eur,needAuth,openLotForm,parseDeck,catalogue,toast}){
  const root=$('#v-relay'),feed=$('#relayFeed'),status=$('#relayStatus'),form=$('#relayForm'),list=$('#relayList');
  const count=items=>Object.values(items).reduce((a,b)=>a+b,0);
  const lines=items=>Object.entries(items).map(([name,n])=>n+' '+name).join('\n');
  const money=n=>eur(n/100);
  const amount=val=>Math.round(Number(val)*100);
  const button=(act,txt,cls='')=>'<button type="button" class="sm '+cls+'" data-act="'+act+'">'+txt+'</button>';
  let state=null,mode='board',user=null,page=0,serial=0,busy=false;
  async function rpc(action,p){
    if(!BH.relay)throw Error('Card Relay needs a connected marketplace account.');
    try{return await BH.relay(action,p)}
    catch(e){throw Error(/schema cache|function .*relay|PGRST202/i.test(e.message)?'Card Relay is awaiting database setup. Nothing has been published.':e.message)}
  }
  function tab(next){
    mode=next;
    root.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tab===mode)));
    const stock=mode==='stock';
    form.hidden=mode==='board';
    $('#relayBoard').hidden=mode!=='board';
    $('#relayBudget').disabled=stock;
    $('#relayShare').hidden=!state?.discord;
    $('#relayBuy').hidden=stock;
    $('#relayLabel').textContent=stock?'My private card list':'Cards I want';
    $('#relayHint').textContent=stock?'Paste your own sale list, one card per line. Saving replaces this private list. Your active listings already match automatically.':'One card per line. Include quantities for a full deck, including staples and side cards.';
    $('#relaySubmit').textContent=stock?'Save my cards':'Post request';
    if(stock)list.value=lines(state?.stock||{});
    $('#relaySubmit').disabled=stock&&!state;list.disabled=stock&&!state;
    $('#relayCheck').textContent='';
    if(!stock&&next==='request')list.value=form.dataset.draft||'';
  }
  function quote(q,closed){
    const pending=q.state==='pending'&&!closed;
    return '<section class="rq" data-quote="'+q.id+'"><strong>'+esc(q.mine?'Your offer':q.seller)+' · '+money(q.price)+'</strong> · '+(pending?(q.turn?'Your turn':'Awaiting reply'):q.state==='agreed'?'Agreed · unpaid':'Closed')+
      '<p>'+esc(q.details)+'</p><details><summary>'+count(q.items)+' cards</summary><pre>'+esc(lines(q.items))+'</pre></details><div class="bar">'+
      (pending?(q.turn?button('accept','Agree at '+money(q.price),'pri')+'<input type="number" aria-label="Counteroffer in euros" step=".01" min=".02" placeholder="€ total">'+button('counter','Counter'):'')+button('decline',q.turn?'Decline':'Withdraw'):'')+
      (q.state==='agreed'?(q.mine?(count(q.items)>1?button('lot','Prepare public lot'):'<a href="#sell">List your card</a>'):'<a href="#seller/'+encodeURIComponent(q.seller)+'">View seller’s shop</a>'):'')+'</div></section>';
  }
  function card(r){
    const entries=Object.entries(r.remaining),n=count(r.remaining),total=count(r.items),closed=r.closed||!n;
    const matches=Object.fromEntries(entries.filter(([k])=>state.available[k]>0).map(([k,v])=>[k,Math.min(v,state.available[k])]));
    const mine=count(matches),agreed=r.quotes.filter(q=>q.state==='agreed').reduce((s,q)=>s+q.price,0);
    const title=Object.keys(r.items).slice(0,2).join(' · ')+(Object.keys(r.items).length>2?' + '+(Object.keys(r.items).length-2)+' more':'');
    return '<article class="relayCard" id="relay-'+r.id+'" data-id="'+r.id+'"><div class="relayTop"><small>'+(r.mine?'YOUR REQUEST':mine?'YOU HAVE '+mine+' OF '+n:'WANTED')+' · #'+r.id+'</small><strong>'+money(r.budget)+' total</strong></div><h3>'+esc(title)+'</h3>'+
      '<p>'+(!n?'All cards agreed':closed?'Closed':n+' of '+total+' still wanted · '+(r.whole?'Whole list only':'Partial offers welcome')+' · Until '+new Date(r.expires).toLocaleDateString())+'</p>'+
      (agreed&&r.mine?'<p>'+money(agreed)+' agreed so far</p>':'')+
      (r.preferences?'<p><strong>Buyer preferences:</strong> '+esc(r.preferences)+' · Confirm details in your offer.</p>':'')+
      '<details><summary>'+(closed?'Original list':'See wanted cards')+'</summary><pre>'+esc(lines(closed?r.items:r.remaining))+'</pre></details>'+
      r.quotes.map(q=>quote(q,closed)).join('')+
      (closed?'':r.mine?button('close','Close request'):r.quotes.some(q=>q.state==='pending')?'':'<details class="relayOffer"><summary>Make an offer</summary><form><label>Cards you can supply<textarea required rows="4" '+(r.whole?'readonly':'')+'>'+esc(lines(r.whole||!mine?r.remaining:matches))+'</textarea></label><label>Condition and language<input name="details" minlength="2" maxlength="180" required placeholder="Near mint, English"></label><label>Total before shipping (€)<input name="price" type="number" required min=".02" max="100000" step=".01" '+(r.whole||!mine||mine===n?'value="'+r.budget/100+'"':'')+'></label><button class="pri">Send offer</button></form></details>')+'</article>';
  }
  function paint(){
    if(!state)return;
    const id=Number(location.hash.split('/')[1]);
    const sorted=state.requests.slice().sort((a,b)=>Number(b.id===id)-Number(a.id===id));
    const show=sorted.filter(r=>r.id===id||$('#relayFilter').value==='all'||($('#relayFilter').value==='mine'?r.mine||r.quotes.length:!r.mine&&!r.closed&&Object.keys(r.remaining).some(k=>state.available[k]>0)));
    feed.innerHTML='<div class="relayGrid">'+(show.map(card).join('')||'<p>No requests here yet. Post a list or add your cards to find matches.</p>')+'</div><div class="bar">'+(page?button('prev','Previous'):'')+(sorted.length===100?button('next','Next'):'')+'</div>';
  }
  async function refresh(){
    const seq=++serial;
    if(!BH.user()){status.textContent='Sign in to see requests and receive offers.';return}
    status.textContent='Checking requests…';
    try{
      const data=await rpc('board',{id:Number(location.hash.split('/')[1])||null,offset:page*100});
      if(seq!==serial||user!==BH.user()?.id)return;
      state=data;status.textContent='';$('#relayShare').hidden=!data.discord;
      if(mode==='stock'&&$('#relaySubmit').disabled)tab('stock');
      paint();
    }catch(e){if(seq===serial)status.textContent=e.message}
  }
  function enter(){
    const current=BH.user()?.id;
    if(user!==current){
      serial++;state=null;feed.innerHTML='';
      if(user){form.reset();delete form.dataset.draft}
      user=current;
    }
    page=0;
    const sub=location.hash.split('/')[1];
    if(root.dataset.deck){form.dataset.draft=root.dataset.deck;delete root.dataset.deck}
    tab(['stock','request'].includes(sub)?sub:'board');
    $('#relayLogin').hidden=!!current;
    refresh();
  }
  async function parse(text){
    const names=await catalogue(),out=new Map(),bad=[];
    const rows=text.split(/\r?\n/).flatMap(raw=>names.has(raw.trim().toLowerCase())?[{name:raw.trim(),qty:1}]:parseDeck(raw));
    for(const {name,qty} of rows){
      const canonical=names.get(name.trim().toLowerCase());
      if(!canonical)bad.push(name);
      else out.set(canonical,(out.get(canonical)||0)+qty);
    }
    if(bad.length)throw Error('Check these card names — '+bad.slice(0,4).join(', '));
    if(!out.size&&text.trim())throw Error('Enter quantities and card names.');
    return Object.fromEntries(out);
  }
  async function act(fn){
    if(busy)return;
    busy=true;
    try{await fn()}catch(e){toast(e.message,false);status.textContent=e.message}finally{busy=false}
  }
  list.oninput=()=>{if(mode==='request')form.dataset.draft=list.value};
  form.onsubmit=e=>{
    e.preventDefault();
    if(!needAuth('Sign in to use Card Relay.',enter))return;
    act(async()=>{
      const stock=mode==='stock',items=await parse(list.value);
      if(!stock&&!count(items))throw Error('Add at least one card.');
      if(stock&&!count(items)&&!confirm('Clear your private list?'))return;
      if(!confirm(stock?'Replace your private list with '+count(items)+' cards?':'Request '+count(items)+' cards for '+money(amount($('#relayBudget').value))+' total?'))return;
      await rpc(stock?'stock':'request',{items,price:stock?null:amount($('#relayBudget').value),whole:$('#relayWhole').checked,broadcast:$('#relayBroadcast').checked});
      if(!stock){delete form.dataset.draft;form.reset()}
      toast(stock?'Private list saved':'Request posted',false);location.hash='relay';
    })
  };
  feed.onsubmit=e=>{
    e.preventDefault();const f=e.target;
    act(async()=>{
      const items=await parse(f.querySelector('textarea').value);
      if(!count(items))throw Error('Choose at least one card.');
      await rpc('quote',{id:+f.closest('article').dataset.id,items,price:amount(f.elements.price.value),details:f.elements.details.value});
      toast('Offer sent',false);await refresh();
    })
  };
  $('#relayFilter').onchange=paint;
  root.onclick=e=>{
    const b=e.target.closest('button');if(!b)return;
    if(b.dataset.tab){location.hash='relay'+(b.dataset.tab==='board'?'':'/'+b.dataset.tab);return}
    const a=b.dataset.act;if(!a)return;
    if(a==='login'){needAuth('Sign in for Card Relay.',enter);return}
    if(a==='refresh')return refresh();
    if(a==='prev'||a==='next'){page+=a==='prev'?-1:1;return refresh()}
    if(a==='preview')return act(async()=>{
      const items=await parse(list.value);
      $('#relayCheck').textContent=count(items)+' cards · '+Object.keys(items).length+' names\n'+lines(items);
    });
    const id=+b.closest('article').dataset.id,r=state.requests.find(x=>x.id===id);
    const box=b.closest('[data-quote]'),q=r.quotes.find(x=>x.id===Number(box?.dataset.quote));
    if(a==='lot'){
      openLotForm();
      $('#lotGame').value='yugioh';$('#lotTitle').value='Card Relay bundle '+id;$('#lotN').value=count(q.items);
      $('#lotPrice').value=q.price/100;$('#lotItems').value=lines(q.items);$('#lotNote').value=q.details;$('#lotAO').checked=false;return;
    }
    act(async()=>{
      const price=a==='counter'?amount(box.querySelector('input').value):null;
      if(a==='counter'&&!(price>=2&&price<=10000000))throw Error('Enter your counteroffer in euros.');
      if(a==='accept'&&!confirm('Agree to '+count(q.items)+' cards for '+money(q.price)+' before shipping? Checkout is separate.'))return;
      if(a==='close'&&!confirm('Close this request and pending offers?'))return;
      await rpc(a,{id,quote:q?.id,revision:q?.revision,price});await refresh();
    })
  };
  return {enter,session(){if(location.hash.startsWith('#relay')&&user!==BH.user()?.id)enter()},
    request(text){root.dataset.deck=text;if(location.hash==='#relay/request')enter();else location.hash='relay/request'}};
};

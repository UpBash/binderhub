/* TrAId: command parsing and a private, deterministic trade-draft conversation. */
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.TrAId=api;
})(typeof window==='undefined'?globalThis:window,function(){
  'use strict';
  const norm=s=>String(s||'').normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' ');
  const code=s=>norm(s).replace(/[\s-]/g,'');
  const conditions=[['MT','Mint'],['NM','Near Mint'],['EX','Excellent'],['GD','Good'],['LP','Light Played'],['PL','Played'],['PO','Poor']];
  const languages=[['EN','English'],['DE','German'],['FR','French'],['IT','Italian'],['ES','Spanish'],['PT','Portuguese'],['NL','Dutch'],['PL','Polish'],['JA','Japanese'],['KO','Korean'],['ZH','Chinese']];
  const parseCommand=text=>{
    const m=String(text).trim().match(/^(wtb|wts)\s+(?:(\d+)\s*x?\s+)?(.+)$/i);
    if(!m)throw Error('Start with WTB (buy) or WTS (sell), then quantity and card name.');
    const quantity=m[2]?Number(m[2]):1;
    const query=m[3].replace(/\s+for my\s+.+$/i,'').trim();
    if(!Number.isInteger(quantity)||quantity<1||quantity>999||!query||query.length>200||/^\d+\s*x?$/i.test(query))
      throw Error('Enter 1–999 copies and a card name.');
    return {type:m[1].toLowerCase(),quantity,query};
  };
  function findCards(d,query){
    const q=norm(query);
    const matches=name=>norm(name)===q;
    const names=[...d.byName.keys()];
    let found=names.filter(matches), printing=null, term=q;
    if(!found.length){
      // A suffix may be a set code or a set+collector-number. Only strip it if
      // actual catalogue printings match; never guess a printing.
      const m=q.match(/^(.+)\s+([a-z0-9-]{3,20})$/);
      if(m){
        const prefix=m[1],suffix=code(m[2]);
        const candidates=names.filter(n=>norm(n).includes(prefix)).map(name=>({
          name, indices:d.byName.get(name).filter(i=>{
            const c=d.cards[i],s=d.sets[c[1]];
            return code(s[0])===suffix||code(s[0]+'-'+c[2])===suffix||code(c[2])===suffix;
          })
        })).filter(x=>x.indices.length);
        if(candidates.length){
          const exact=candidates.filter(x=>norm(x.name)===prefix);
          printing=exact.length?exact:candidates;
          return printing;
        }
      }
      found=names.filter(n=>norm(n).includes(term));
    }
    return found.sort((a,b)=>a.localeCompare(b)).map(name=>({name,indices:d.byName.get(name)}));
  }
  function parsePrice(text,kind){
    const m=String(text).trim().match(/^(?:€\s*)?(\d{1,6}(?:[.,]\d{1,2})?)\s*(?:€|eur|euros?)?\s*(?:each|per card|total)?$/i);
    if(!m)throw Error('Enter a euro amount with at most two decimal places, e.g. 12.50.');
    if(kind==='wtb'&&/(?:each|per card)\s*$/i.test(text))throw Error('For WTB, enter the total budget for all copies.');
    if(kind==='wts'&&/total\s*$/i.test(text))throw Error('For WTS, enter the price per card.');
    const cents=Math.round(Number(m[1].replace(',','.'))*100);
    if(cents<2||cents>10000000)throw Error('Enter an amount between €0.02 and €100,000.');
    return cents;
  }
  function selectListing(draft,row){
    if(draft.type!=='wts'||!row||!draft.condition||!draft.language||!draft.cents)throw Error('Complete the listing details first.');
    return {...row,quantity:draft.quantity,price:draft.cents/100,condition:draft.condition,language:draft.language,
      foil:!!draft.foil,first_ed:!!draft.first,accepts_offers:!!draft.offers};
  }
  function requestPayload(draft){
    if(draft.type!=='wtb'||!draft.name||!draft.cents||!draft.printLabel||!draft.condition||!draft.language)throw Error('Complete the request first.');
    return {items:{[draft.name]:draft.quantity},price:draft.cents,whole:false,broadcast:false,
      preferences:[draft.printLabel,draft.condition==='ANY'?'Any condition':draft.condition,
        draft.language==='ANY'?'Any language':draft.language].join(' · ')};
  }
  function create({getCatalogue,cardRow,backend,needAuth,eur,root}){
    const $=s=>root.querySelector(s),log=$('#traidLog'),form=$('#traidForm'),field=$('#traidInput'),
      actions=$('#traidActions'),send=$('#traidSend'),resetButton=$('#traidReset'),demo=$('#traidDemo');
    let draft=null,step='command',choices=[],busy=false,catalogue=null,owner=null,generation=0;
    const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n};
    function say(text,who='bot'){
      const bubble=el('div',null,'traidBubble '+who);
      bubble.append(el('span',who==='bot'?'TrAId':'You','traidSpeaker'),el('div',text));
      log.append(bubble);log.scrollTop=log.scrollHeight;
    }
    function link(parent,href,title){const a=el('a',title,'btn');a.href=href;parent.append(a)}
    function button(parent,title,fn,primary=false){
      const b=el('button',title,primary?'pri':'');b.type='button';b.onclick=fn;parent.append(b);return b;
    }
    function setBusy(v){busy=v;send.disabled=v;field.disabled=v;resetButton.disabled=v;actions.querySelectorAll('button,input,select').forEach(b=>b.disabled=v)}
    function ask(question,next,opts=[]){
      step=next;choices=opts;actions.replaceChildren();say(question);
      if(opts.length){
        // Native select is accessible and keeps large printing lists compact.
        const select=el('select');select.setAttribute('aria-label',question);
        select.append(new Option('Choose…',''));
        opts.forEach((o,i)=>select.append(new Option(o.label,String(i))));
        actions.append(select);
        button(actions,'Select',()=>{if(select.value!=='')answer(String(Number(select.value)+1))},true);
      }
      field.placeholder=opts.length?'Type your choice or select above…':next==='price'?'Enter amount in euros…':'Type a WTB or WTS command…';
    }
    function clearDraft(){draft=null;step='command';choices=[];delete root.dataset.intent;actions.replaceChildren();field.placeholder='wtb 3x impulse';}
    function welcome(){say('Tell me what you want to buy or sell. I’ll find the card, ask for the missing details and show a draft before anything is published.');}
    function reset(){generation++;clearDraft();log.replaceChildren();field.value='';welcome();field.focus();}
    function printing(){
      const indices=draft.match.indices.slice().sort((a,b)=>(catalogue.rank?.get(catalogue.cards[a][1])??0)-(catalogue.rank?.get(catalogue.cards[b][1])??0)||a-b);
      const opts=indices.map(i=>{const c=catalogue.cards[i],s=catalogue.sets[c[1]];return {value:i,label:[s[0]+' · '+c[2],s[1],c[3],c[4]].filter(Boolean).join(' · ')}});
      if(draft.type==='wtb')opts.unshift({value:null,label:'Any printing'});
      ask('Which printing of '+draft.name+'?', 'printing',opts);
    }
    function pickName(m){draft.match=m;draft.name=m.name;printing();}
    function option(text){
      const n=/^\d+$/.test(text.trim())?Number(text)-1:-1;
      return choices[n]||choices.find(o=>norm(o.label)===norm(text)||norm(o.value)===norm(text));
    }
    function details(){
      const opts=conditions.map(([value,label])=>({value,label:value+' · '+label}));
      if(draft.type==='wtb')opts.unshift({value:'ANY',label:'Any condition'});
      ask(draft.type==='wts'?'What condition are the cards in?':'Preferred minimum condition?','condition',opts);
    }
    function language(){
      const opts=languages.map(([value,label])=>({value,label:value+' · '+label}));
      if(draft.type==='wtb')opts.unshift({value:'ANY',label:'Any language'});
      ask('Which language?','language',opts);
    }
    function summary(){
      step='confirm';choices=[];actions.replaceChildren();
      const sale=draft.type==='wts';
      say((sale?'Ready to list':'Ready to request')+' '+draft.quantity+' × '+draft.name+'\n'+draft.printLabel+'\n'+
        (draft.condition==='ANY'?'Any condition':draft.condition)+' · '+(draft.language==='ANY'?'Any language':draft.language)+'\n'+
        (sale?eur(draft.cents/100)+' each · '+eur(draft.cents*draft.quantity/100)+' total':eur(draft.cents/100)+' total budget before shipping')+
        (sale?'':'\nPreferences guide seller offers; review each offer before agreeing. No purchase will be made.'));
      if(sale){
        for(const [key,title,initial] of [['foil','Foil',false],['first','1st Edition',false],['offers','Accept price offers',true]]){
          draft[key]=initial;const label=el('label',null,'traidFlag'),input=el('input');input.type='checkbox';input.checked=initial;input.onchange=()=>draft[key]=input.checked;label.append(input,document.createTextNode(title));actions.append(label);
        }
      }
      button(actions,sale?'Confirm listing':'Confirm buy request',publish,true);
      button(actions,'Cancel draft',()=>{clearDraft();say('Draft cancelled. Nothing was published.')});
      field.placeholder='Type confirm or cancel…';
    }
    async function publish(){
      if(busy||step!=='confirm')return;
      if(!backend.user()){needAuth('Sign in to confirm your TrAId draft.',()=>{say('Signed in. Review and confirm again to publish.');});return}
      const uid=backend.user().id, token=generation, item=draft;
      setBusy(true);
      try{
        const sale=item.type==='wts';
        const result=sale?await backend.addListing(selectListing(item,cardRow(catalogue,item.printIndex))):
          await backend.traidRequest(requestPayload(item));
        if(token!==generation||backend.user()?.id!==uid)return;
        clearDraft();
        say(sale?(backend.mode==='demo'?'Demo listing saved on this browser.':'Your listing is published.'):(backend.mode==='demo'?'Demo buy request saved on this browser. No real sellers were notified.':'Buy request #'+result.id+' posted. Matching sellers can respond in Card Relay.'));
        if(sale)link(actions,'#account/listings','My listings');
        else if(backend.mode!=='demo')link(actions,'#relay/'+encodeURIComponent(result.id),'Open buy request');
        refreshDemo();
      }catch(e){if(token===generation)say(/Action unavailable|schema cache|PGRST202|function .*relay/i.test(e.message)?'TrAId buy requests need the development database update. Nothing was posted.':e.message+' — check your listings or requests before retrying.')}
      finally{setBusy(false)}
    }
    async function answer(text){
      if(busy||!text.trim())return;
      say(text,'user');field.value='';
      try{
        if(/^cancel$/i.test(text.trim())){clearDraft();say('Draft cancelled. Nothing was published.');return}
        if(step==='confirm'){if(/^confirm$/i.test(text.trim()))await publish();else say('Use Confirm or Cancel. To change details, start another command.');return}
        if(step==='command'||/^(wtb|wts)\s/i.test(text)){
          const command=parseCommand(text);clearDraft();draft=command;root.dataset.intent=command.type;
          const token=generation;setBusy(true);
          try{catalogue=await getCatalogue()}finally{setBusy(false)}
          if(token!==generation)return;
          const found=findCards(catalogue,draft.query);
          if(!found.length){clearDraft();say('No matching Yu-Gi-Oh! cards. Try another name or set code.');return}
          if(found.length>40){clearDraft();say('That matches '+found.length+' cards. Please use a more specific name.');return}
          if(found.length===1)pickName(found[0]);
          else ask('Which card did you mean?','name',found.map(value=>({value,label:value.name})));
          return;
        }
        if(step==='price'){draft.cents=parsePrice(text,draft.type);summary();return}
        const o=option(text);
        // Accept common condition/language names in addition to the displayed code.
        const named=choices.find(x=>norm(x.label.split(' · ').at(-1))===norm(text));
        const picked=o||named;
        if(!picked){say('Choose one of the displayed options.');return}
        if(step==='name')pickName(picked.value);
        else if(step==='printing'){draft.printIndex=picked.value;draft.printLabel=picked.label;details();}
        else if(step==='condition'){draft.condition=picked.value;language();}
        else if(step==='language'){draft.language=picked.value;ask(draft.type==='wts'?'Price per card in euros?':'Total budget for all copies in euros, before shipping?','price');}
      }catch(e){say(e.message)}
    }
    async function refreshDemo(){
      demo.replaceChildren();
      if(backend.mode!=='demo'||!backend.user())return;
      const uid=backend.user().id;
      try{
        const records=await backend.traidDemoRequests();if(backend.user()?.id!==uid)return;
        demo.append(el('h3','Your demo buy requests'));
        if(!records.length)demo.append(el('p','No local requests yet.','st'));
        records.forEach(r=>{const entry=el('div',null,'traidRecord');entry.append(el('div',Object.entries(r.items).map(([name,n])=>n+' × '+name).join(', ')+' · '+eur(r.price/100)),el('small',r.preferences,'st'));
          button(entry,'Close',async()=>{try{await backend.closeTraIDemoRequest(r.id);refreshDemo()}catch(e){say(e.message)}});demo.append(entry)});
      }catch(e){demo.append(el('p',e.message,'st'))}
    }
    function session(){
      const next=backend.user()?.id||null;
      if(owner&&owner!==next){generation++;clearDraft();log.replaceChildren();field.value='';welcome();}
      owner=next;
      refreshDemo();
    }
    form.onsubmit=e=>{e.preventDefault();answer(field.value)};
    resetButton.onclick=()=>{if(!busy)reset()};
    root.querySelectorAll('[data-traid-example]').forEach(b=>b.onclick=()=>{if(!busy){field.value=b.dataset.traidExample;field.focus()}});
    welcome();
    return {enter(){session()},session};
  }
  return {parseCommand,findCards,parsePrice,selectListing,requestPayload,create};
});

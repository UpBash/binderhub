const assert=require('node:assert/strict');
const T=require('../js/traid.js');
const d={
  cards:[['Dominus Impulse',0,'EN001','Secret Rare',''],['Dominus Impulse',1,'EN007','Ultra Rare',''],['Impulse',1,'EN008','Common',''],['Bandit',0,'EN009','Rare','']],
  sets:[['MZMU','First'],['ROTA','Second']],
  byName:new Map([['Dominus Impulse',[0,1]],['Impulse',[2]],['Bandit',[3]]])
};
assert.deepEqual(T.parseCommand('WTB 3x Dominus Impulse for my deck'),{type:'wtb',quantity:3,query:'Dominus Impulse'});
assert.deepEqual(T.parseCommand('wts bandit'),{type:'wts',quantity:1,query:'bandit'});
assert.throws(()=>T.parseCommand('wts 0x bandit'));
assert.throws(()=>T.parseCommand('wtb 1000x impulse'));
assert.throws(()=>T.parseCommand('wts 3x'));
assert.deepEqual(T.findCards(d,'dominus impulse mzmu'),[{name:'Dominus Impulse',indices:[0]}]);
assert.deepEqual(T.findCards(d,'dominus impulse rota-en007'),[{name:'Dominus Impulse',indices:[1]}]);
assert.deepEqual(T.findCards(d,'impulse'),[{name:'Impulse',indices:[2]}]);
assert.deepEqual(T.findCards(d,'dominus'),[{name:'Dominus Impulse',indices:[0,1]}]);
assert.deepEqual(T.findCards(d,'no match'),[]);
assert.equal(T.parsePrice('€25,10 each'),2510);
assert.throws(()=>T.parsePrice('25 each','wtb'));assert.throws(()=>T.parsePrice('25 total','wts'));
assert.throws(()=>T.parsePrice('-2'));assert.throws(()=>T.parsePrice('0.001'));
assert.throws(()=>T.parsePrice('Infinity'));
const draft={type:'wts',quantity:3,condition:'NM',language:'EN',cents:2500,foil:true};
assert.deepEqual(T.selectListing(draft,{card_key:'x'}),{card_key:'x',quantity:3,price:25,condition:'NM',language:'EN',foil:true,first_ed:false,accepts_offers:false});
const req=T.requestPayload({...draft,type:'wtb',name:'Dominus Impulse',printLabel:'Any printing',language:'ANY'});
assert.deepEqual(req,{items:{'Dominus Impulse':3},price:2500,whole:false,broadcast:false,preferences:'Any printing · NM · Any language'});
assert.throws(()=>T.requestPayload({...draft,type:'wtb'}));
console.log('TrAId command, matching, money and request checks passed');

// Exercise the actual controller with a minimal DOM and asynchronous backend.
(async()=>{
  class Node {
    constructor(tag,text=''){this.tag=tag;this.text=text;this.children=[];this.value='';this.dataset={};}
    set textContent(t){this.text=String(t)}
    get textContent(){return this.text+this.children.map(n=>n.textContent).join('')}
    append(...nodes){this.children.push(...nodes)}
    replaceChildren(...nodes){this.children=nodes}
    setAttribute(){}
    focus(){}
    querySelectorAll(){return this.children.filter(n=>['button','input','select'].includes(n.tag))}
  }
  global.document={createElement:t=>new Node(t),createTextNode:t=>new Node('text',t)};
  global.Option=class extends Node{constructor(t,v){super('option',t);this.value=v}};
  const nodes=Object.fromEntries(['#traidLog','#traidForm','#traidInput','#traidActions','#traidSend','#traidReset','#traidDemo'].map(id=>[id,new Node('div')]));
  const root={dataset:{},querySelector:s=>nodes[s],querySelectorAll:()=>[]};
  let user=null,authCalls=0,buys=[],sells=[];
  const backend={mode:'supabase',user:()=>user,traidRequest:async p=>{buys.push(p);return {id:1}},
    addListing:async p=>{sells.push(p);return {id:2}}};
  const chat=T.create({root,backend,needAuth:()=>authCalls++,eur:n=>'€'+n.toFixed(2),getCatalogue:async()=>d,cardRow:(cat,i)=>({card_key:'printing-'+i})});
  const tick=()=>new Promise(r=>setImmediate(r));
  const send=async text=>{nodes['#traidInput'].value=text;nodes['#traidForm'].onsubmit({preventDefault(){}});await tick()};
  const log=nodes['#traidLog'];
  const action=label=>nodes['#traidActions'].children.find(n=>n.text===label);
  await send('wtb 3x dominus impulse');assert.equal(root.dataset.intent,'wtb');await send('Any printing');await send('NM');await send('English');await send('30');
  assert.match(log.textContent,/3 × Dominus Impulse/);
  assert.equal(buys.length,0);
  await action('Confirm buy request').onclick();
  assert.equal(authCalls,1);assert.equal(buys.length,0);
  user={id:'buyer'};chat.session();
  assert.equal(buys.length,0);
  const confirm=action('Confirm buy request');
  await Promise.all([confirm.onclick(),confirm.onclick()]);
  assert.equal(buys.length,1);assert.equal(root.dataset.intent,undefined);assert.deepEqual(buys[0].items,{'Dominus Impulse':3});
  await send('wts 2x dominus impulse mzmu');assert.equal(root.dataset.intent,'wts');await send('1');await send('NM');await send('EN');await send('10');
  assert.equal(sells.length,0);await action('Confirm listing').onclick();
  assert.equal(sells.length,1);assert.equal(sells[0].quantity,2);assert.equal(sells[0].price,10);assert.equal(sells[0].card_key,'printing-0');
  await send('wts 1x bandit');await send('1');await send('NM');await send('EN');await send('12');await send('cancel');
  assert.equal(sells.length,1);assert.equal(root.dataset.intent,undefined);
  user=null;chat.session();assert.doesNotMatch(log.textContent,/Dominus Impulse/);
  console.log('TrAId confirmation, sign-in, cancellation and session checks passed');
})().catch(e=>{console.error(e);process.exitCode=1});

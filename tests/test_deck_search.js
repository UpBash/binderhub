const fs=require('node:fs'),assert=require('node:assert/strict');
const script=fs.readFileSync('index.html','utf8');
const read=name=>JSON.parse(fs.readFileSync('data/yugioh/tops/'+name+'.json'));
const G='yugioh',META_INDEX=read('index');
const {findMetaDeck,deckFormats,metaText}=new Function('G','META_INDEX',script.slice(script.indexOf('function findMetaDeck'),script.indexOf('async function renderMetaStats'))+';return {findMetaDeck,deckFormats,metaText}')(G,META_INDEX);
for(const q of ['Salaman','salamangrest deck','SALAMANGREAT DECK'])assert.equal(findMetaDeck(q).name,'Salamangreat');
assert.equal(findMetaDeck('toon').name,'Toon');
const buckets={},seen=new Set();
for(const [name,a] of Object.entries(META_INDEX.archetypes)){
  const rows=(buckets[a.bucket]??=read(a.bucket))[name];
  assert.equal(rows.length,a.deck_count);
  for(const row of rows){
    assert(!seen.has(row.url));seen.add(row.url);
    for(const id of [...row.main,...row.extra,...row.side])assert(META_INDEX.cards[id]);
  }
  for(const f of Object.values(deckFormats(rows,META_INDEX.cards))){
    const d=f.example;
    const copies=metaText(f).split('\n').reduce((n,line)=>n+parseInt(line),0);
    assert.equal(copies,d.main.length+d.extra.length+d.side.length);
  }
}
assert.equal(seen.size,META_INDEX.deck_count);
console.log('Verified',seen.size,'decklists');

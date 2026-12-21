const {config,defaults}=require('./site.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const env={DEV_PROJECT:'d'.repeat(20),TEST_PROJECT:'t'.repeat(20),PUBLISHABLE_KEY:'sb_publishable_localfixture'};
const prod=defaults('www.binderhub.eu');
const live=new URL(prod.supabaseUrl).hostname.split('.')[0];
for(const host of ['dev.binderhub.pages.dev','test.binderhub.pages.dev','localhost','binderhub.pages.dev.example.org']){
  assert.equal(defaults(host).supabaseUrl,'');
}
for(const [stage,ref] of [['dev',env.DEV_PROJECT],['test',env.TEST_PROJECT],['prod',live]]){
  const args={...env,PROJECT_REF:ref};
  assert.equal(config(stage,args).supabaseUrl,'https://'+ref+'.supabase.co');
  assert.throws(()=>config(stage,{...args,PUBLISHABLE_KEY:'sb_secret_fixture'}));
  assert.throws(()=>config(stage,{...args,PROJECT_REF:'wrong'}));
  assert.throws(()=>config(stage,{...args,DEV_PROJECT:live}));
  assert.throws(()=>config(stage,{...args,TEST_PROJECT:env.DEV_PROJECT}));
}
const page=fs.readFileSync('index.html','utf8');
for(const [,tag,body] of page.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)){
  const src=tag.match(/src="([^"]+)"/)?.[1];
  if(src&&!src.includes('://')) new vm.Script(fs.readFileSync(src,'utf8'),{filename:src});
  else if(!tag.includes('application/')) new vm.Script(body,{filename:'index.html'});
}
console.log('Environment isolation and app scripts passed');

require("../tests/traid.cjs");

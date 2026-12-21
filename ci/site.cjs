const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

function defaults(hostname) {
  const window = {location:{hostname}};
  vm.runInNewContext(fs.readFileSync('config.js','utf8'), {window});
  return window.BH_CONFIG;
}
function config(stage, env) {
  assert(['dev','test','prod'].includes(stage), 'Unknown environment');
  const prod = defaults('www.binderhub.eu');
  const refs = [env.DEV_PROJECT,env.TEST_PROJECT,new URL(prod.supabaseUrl).hostname.split('.')[0]];
  assert(refs.every(x=>/^[a-z0-9]{20}$/.test(x||'')) && new Set(refs).size===3,
    'Configure distinct DEV_PROJECT and TEST_PROJECT Supabase project references');
  const ref = refs[['dev','test','prod'].indexOf(stage)];
  assert.equal(env.PROJECT_REF, ref, 'Wrong GitHub environment for this stage');
  assert(/^sb_publishable_[A-Za-z0-9_-]+$/.test(env.PUBLISHABLE_KEY||''),'Expected a publishable Supabase key');
  if(stage!=='prod') assert.notEqual(env.PUBLISHABLE_KEY,prod.supabaseAnonKey,'Live key in preview');
  const settings = stage==='prod'?prod:defaults('localhost');
  return {...settings,environment:stage,supabaseUrl:'https://'+ref+'.supabase.co',supabaseAnonKey:env.PUBLISHABLE_KEY};
}
if(require.main===module){
  const settings=config(process.argv[2],process.env);
  fs.mkdirSync('_site');
  for(const path of ['index.html','manifest.webmanifest','sw.js','icons','js','i18n','vendor','data']){
    fs.cpSync(path,'_site/'+path,{recursive:true});
  }
  fs.writeFileSync('_site/config.js','window.BH_CONFIG = '+JSON.stringify(settings)+';\n');
}
module.exports={config,defaults};

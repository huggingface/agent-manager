// Native receipt recovery, isolated server and transcripts; no CLI/model starts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasLaterCodexInput, recoverCodexDelivery } from '../src/delivery-recovery.js';
import { nativeFetch as fetch } from './native-client.mjs';
const now = Date.now(), at = new Date(now - 20_000).toISOString();
const failure = { code: 'input-not-submitted', at, typed: true, from: 'Agent Manager', summary: 'Submission unconfirmed' };
const base = { cli: 'codex', codexRollout: '/pinned.jsonl', deliveryError: failure };
const accepted = { lastPromptTs: now - 10_000 };
assert.ok(hasLaterCodexInput(base, accepted, now));
for (const digest of [null, {}, {lastPromptTs: now - 30_000}, {lastPromptTs: Date.parse(at)},
  {lastAnswerTs: now - 1000}, {lastPromptTs: now + 1}, {lastPromptTs: '123'},
  {...accepted, activityError:'activity-incomplete'}]) assert.equal(hasLaterCodexInput(base, digest, now), false);
for (const session of [{...base, cli:'claude'}, {...base, codexRollout:null},
  {...base, deliveryError:null}, {...base, deliveryError:{...failure, at:'bad'}},
  {...base, deliveryError:{...failure, code:'different-error'}}]) assert.equal(hasLaterCodexInput(session, accepted, now), false);
// While a targeted read waits, a newer failure, repin or deletion must win.
for (const variant of ['recovered','new-warning','repin','new-thread','deleted','shared','unsent']) {
 const observed={...base,id:'guard',codexSessionId:'thread'};
 let current=variant==='deleted'?null:{...observed};
 if(variant==='new-warning')current.deliveryError={...failure};
 if(variant==='repin')current.codexRollout='/other.jsonl';
 if(variant==='new-thread')current.codexSessionId='another';
 let writes=0;
 const store={get:()=>current,update:(_,patch)=>{writes++;current={...current,...patch};}};
 recoverCodexDelivery(observed,accepted,{store,isShared:()=>variant==='shared',unsubmittedInput:()=>variant==='unsent'?'still on the line':null});
 assert.equal(writes,variant==='recovered'?1:0,variant);
}
console.log('PASS newer warning, repin, deletion, shared runtime and protected unsent composer are retained');

console.log('PASS native user input is required; idle, replies, stale/future/incomplete evidence never clears it');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-delivery-recovery-'));
const data = path.join(root,'data'), home = path.join(root,'home'), work = path.join(data,'workspaces','fixture'), pub = path.join(root,'public');
for(const d of [home,work,pub]) fs.mkdirSync(d,{recursive:true});
fs.writeFileSync(path.join(pub,'index.html'),'<html>fixture</html>');
const record = (role, text, ts) => JSON.stringify({type:'response_item',timestamp:new Date(ts).toISOString(),payload:{type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]}})+'\n';
const fixture = (id, turns) => {
 const file = path.join(home,`${id}.jsonl`);
 fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id,cwd:work}})+'\n'+turns);
 return { id, name:id, cli:'codex', path:'fixture', sessionUuid:id, codexSessionId:id, codexRollout:file,
   createdAt:new Date(now-100_000).toISOString(),deliveryError:{...failure} };
};
const sessions = [fixture('late-meta',record('user','restart message',now-10_000)+record('assistant','done',now-5000)),
 fixture('late-agents',record('user','restart message',now-10_000)),
 fixture('late-single',record('user','restart message',now-10_000)),
 fixture('late-bulk',record('user','restart message',now-10_000)),
 fixture('actually-unsent',record('user','older prompt',now-30_000)+record('assistant','late answer is not a receipt',now-1000)),
 fixture('instructions-only',record('user','<environment_context>not a prompt</environment_context>',now-1000)),
 fixture('incomplete',record('user','accepted but scan incomplete',now-1000)+JSON.stringify({type:'ignored',padding:'x'.repeat(17*1024*1024)})+'\n')];
fs.writeFileSync(path.join(data,'sessions.json'),JSON.stringify(sessions));
const portServer=net.createServer().listen(0,'127.0.0.1');await once(portServer,'listening');const port=portServer.address().port;await new Promise(r=>portServer.close(r));
const safe = Object.fromEntries(['PATH','LANG','TZ'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));
const backend=spawn(process.execPath,['src/index.js'],{cwd:path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),env:{...safe,
 HOME:home,PORT:String(port),DATA_DIR:data,PUBLIC_DIR:pub,CODEX_HOME:home,AM_ALLOW_MISSING_ORIGIN:'1',AM_CLAUDE_MODEL_PROBE:'0'},stdio:['ignore','pipe','pipe']});
let logs='';backend.stdout.on('data',b=>logs+=b);backend.stderr.on('data',b=>logs+=b);
const get=async url=>{const r=await fetch(`http://127.0.0.1:${port}${url}`,{headers:{'X-AM-Request':'1'}});assert.equal(r.status,200,await r.clone().text());return r.json();};
const stored=id=>JSON.parse(fs.readFileSync(path.join(data,'sessions.json'),'utf8')).find(s=>s.id===id);
try {
 const end=Date.now()+15_000;
 for(;;){try{await get('/api/health');break;}catch(e){if(Date.now()>end||backend.exitCode!==null)throw Error(logs+'\n'+e);await new Promise(r=>setTimeout(r,50));}}
 await get('/api/meta/late-meta');assert.equal(stored('late-meta').deliveryError,undefined);
 await get('/api/agents/late-single');assert.equal(stored('late-single').deliveryError,undefined);
 const agents=await get('/api/agents');assert.equal(agents.agents.find(s=>s.id==='late-agents').deliveryError,null);
 // Exercise bulk metadata recovery after the earlier reads kept a real failure.
 assert.equal(stored('actually-unsent').deliveryError.code,failure.code);
 assert.equal(stored('instructions-only').deliveryError.code,failure.code);
 assert.equal(stored('incomplete').deliveryError.code,failure.code);
 fs.appendFileSync(stored('actually-unsent').codexRollout,record('user','a real subsequent input',Date.now()));
 await get('/api/meta?fresh=1');assert.equal(stored('actually-unsent').deliveryError,undefined);
 for(const endpoint of ['/api/sessions','/api/tree','/api/meta']) {
  const body=await get(endpoint);const rows=Array.isArray(body)?body:body.sessions;
  assert.equal(rows.find(s=>s.id==='late-meta').deliveryError,undefined);
  assert.ok(rows.find(s=>s.id==='instructions-only').deliveryError);
 }
 assert.equal(stored('incomplete').deliveryError.code,failure.code);
 assert.equal((await get('/api/sessions')).some(s=>s.terminalRunning),false,'a read must never launch a model');
 console.log('PASS targeted/bulk metadata and agent routes persist recovery; actual unsent and incomplete warnings survive across all roster surfaces; no CLI starts');
} finally {
 backend.kill('SIGTERM');await once(backend,'exit');fs.rmSync(root,{recursive:true,force:true});
}

import assert from 'node:assert/strict';
import {LedgerClient} from '../../web/client.js';

// The test host is Go's IPv4/IPv6 loopback-only httptest server. These two
// small adapters represent browser persistence and interrupted HTTP replies.
const origin=new URL(process.env.DAYMARK_TEST_ORIGIN);
assert.ok(['127.0.0.1','[::1]'].includes(origin.hostname));
const saved=new Map(), sessions=new Map();
const store={
  async change(keys,update){
    const current=Object.fromEntries(keys.map(k=>[k,structuredClone(saved.get(k))]));
    const {writes={},value}=update(current);
    for (const [key,v] of Object.entries(writes)) {
      if(v==null)saved.delete(key);else saved.set(key,structuredClone(v));
    }
    return value;
  },
  async read(key){return structuredClone(saved.get(key));},
};
let drop='', disconnected=false;
const win={
  location:{hash:'#ticket='+encodeURIComponent(process.env.DAYMARK_TEST_TICKET),pathname:'/',search:''},
  history:{replaceState(){win.location.hash='';}},
  sessionStorage:{getItem:k=>sessions.get(k),setItem:(k,v)=>sessions.set(k,v)},
  fetch:async(path,options)=>{
    if(disconnected)throw new TypeError('Offline');
    const result=await fetch(new URL(path,origin),options);
    if(drop===path){drop='';await result.arrayBuffer();throw new TypeError('Lost acknowledgement');}
    return result;
  },
};
async function open(){
  const client=new LedgerClient({win,store});client.schedule=()=>{};
  await client.init(); await client.sync();return client;
}
const row=(id,amountCents)=>({id,label:id,kind:'expense',category:'groceries',date:'2026-02-04',amountCents,note:''});
let c=await open();
const backup=row('backup-row',350);
await c.saveEntry(backup);await c.sync();await c.deleteEntry(backup.id,1);await c.sync();
disconnected=true;
assert.deepEqual(await c.restoreEntries([backup]),{added:0,restored:1,skipped:0});
await c.sync();assert.equal(c.snapshot().status,'offline');
disconnected=false;drop='/api/restore/'+backup.id;
await c.sync();assert.equal(c.snapshot().pending,1);
c=await open();assert.equal(c.snapshot().pending,0);
assert.equal(c.snapshot().entries.find(e=>e.id===backup.id).version,3);
assert.deepEqual(await c.restoreEntries([backup]),{added:0,restored:0,skipped:1});

const records=[row('owned',110),row('changed',240),row('deleted',580),row('coincident',760)];
// A concurrent, identical write appears after the importing device's snapshot.
await c.request('PUT','/api/entries/coincident',{baseVersion:0,entry:records[3]});
assert.equal(await c.importEntries(records,{name:'Annual.csv'}),4);
drop='/api/import';await c.sync();assert.equal(c.snapshot().lastImport.queued,4);
c=await open();assert.equal(c.snapshot().lastImport.saved,3);assert.equal(c.snapshot().lastImport.skipped,1);
await c.request('PUT','/api/entries/changed',{baseVersion:1,entry:{...records[1],amountCents:999}});
await c.request('DELETE','/api/entries/deleted',{baseVersion:1});
disconnected=true;await c.undoLastImport(c.snapshot().lastImport.id);await c.sync();
disconnected=false;drop='/api/entries/owned';await c.sync();
c=await open();
assert.equal(c.snapshot().lastImport.undone,1);
assert.equal(c.snapshot().lastImport.skipped,3);
assert.equal(c.snapshot().entries.find(e=>e.id==='changed').amountCents,999);
assert.equal(c.snapshot().conflicts.length,0);
assert.equal(await c.importEntries(records,{name:'Annual.csv'}),1);await c.sync();
assert.equal(c.snapshot().entries.find(e=>e.id==='owned').version,3);
assert.equal(c.snapshot().entries.some(e=>e.id==='deleted'),false);

// Backup recovery is one durable local transaction with an independent server
// acknowledgement for each selected entry and the optionally selected plan.
const months=await c.restoreBackup([row('backup-plus-plan',795)],{name:'Planner backup',plan:{years:14},planVersion:c.snapshot().planVersion});
drop='/api/plan';await c.sync();
assert.equal(c.getRestoreReceipt(months.id).acknowledged,1);
assert.equal(c.getRestoreReceipt(months.id).queued,1);
c=await open();assert.equal(c.getRestoreReceipt(months.id).acknowledged,2);
assert.equal(c.snapshot().plan.years,14);
const conflict=await c.restoreBackup([row('collision-with-pc',270)],{name:'Conflict backup'});
await c.request('PUT','/api/entries/collision-with-pc',{baseVersion:0,entry:row('collision-with-pc',450)});
await c.sync();assert.equal(c.getRestoreReceipt(conflict.id).conflicts,1);
await c.resolveConflict('entry:collision-with-pc','remote',1);await c.sync();
c=await open();assert.equal(c.snapshot().status,'synced');
assert.equal(c.getRestoreReceipt(conflict.id).keptWindows,1);
assert.equal(c.getRestoreReceipt(conflict.id).acknowledged,0);
assert.equal(c.snapshot().entries.find(e=>e.id==='collision-with-pc').amountCents,450);

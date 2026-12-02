import assert from 'node:assert/strict';
import test from 'node:test';
import { spendingContext } from '../web/assistant.js';

const row = (id,date,amountCents,kind='expense') => ({id,date,amountCents,kind,category:kind==='expense'?'coffee':'income',label:'Private merchant',note:'Private note',version:4});
test('assistant shares only selected fields and month-to-date totals by default',()=>{
  const entries=[row('a','2026-12-01',450),row('b','2026-12-03',1000),row('c','2026-11-30',100),row('d','2026-12-02',2500,'income')];
  const ctx=spendingContext(entries,{startingCents:4000},{today:'2026-12-02'});
  assert.equal(ctx.expenseCents,450);
  assert.equal(ctx.incomeCents,2500);
  assert.equal(ctx.entryCount,2);
  assert.deepEqual(ctx.categories,[{category:'Coffee & tea',expenseCents:450,count:1}]);
  assert.doesNotMatch(JSON.stringify(ctx),/Private|startingCents|version/);
});
test('individual details are bounded, sorted and exclude notes, ids and credentials',()=>{
  const entries=Array.from({length:72},(_,i)=>row(String(i),'2026-12-01',100));
  const ctx=spendingContext(entries,{startingCents:4000,providerKey:'unrelated'},{period:'all',includePlan:true,details:true});
  assert.equal(ctx.entryCount,72);
  assert.equal(ctx.entries.length,60);
  assert.equal(ctx.detailCountOmitted,12);
  assert.deepEqual(ctx.savedPlan,{startingCents:4000});
  assert.doesNotMatch(JSON.stringify(ctx),/Private note|unrelated|version|"id"/);
  assert.match(JSON.stringify(ctx),/Private merchant/);
});

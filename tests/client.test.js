import test from 'node:test';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import { LedgerClient, RequestError } from '../web/client.js';
import {statementMatch} from '../web/statement-parser.js';
import {makeBackup,transactionCSV} from '../web/connections-data.js';

class MemoryStore {
  values = new Map();
  async change(keys, apply) {
    const records = Object.fromEntries(keys.map(k => [k, structuredClone(this.values.get(k))]));
    const result = apply(records);
    if (this.quotaExceeded && result.writes) throw new Error('Storage quota exceeded.');
    for (const [key, value] of Object.entries(result.writes || {})) {
      if (value === null) this.values.delete(key);
      else this.values.set(key, structuredClone(value));
    }
    return result.value;
  }
  read(k) { return this.change([k], v => ({ value: v[k] })); }
  async keys() { return [...this.values.keys()]; }
}
const sample = overrides => ({
  kind: 'expense', label: 'Milk tea', category: 'Food & drinks', date: '2026-11-23', amountCents: 625, ...overrides,
});
const reviewHash=pairs=>createHash('sha256').update(pairs.sort().join('\n')).digest('hex');
function sameEntry(left,right) {
  if (!left || !right) return false;
  if (!left.statementMatch || !right.statementMatch) {
    left={...left};right={...right};delete left.statementMatch;delete right.statementMatch;
  }
  return isDeepStrictEqual(left,right);
}
function fakeHost(hostId) {
  return { hostId, entries: new Map(), tombstones: new Map(), mutations:new Map(),undoTombstones:new Map(),deletedMatches:new Map(),plan: new LedgerClient().snapshot().plan, planVersion: 0 };
}
function harness() {
  const store = new MemoryStore();
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const hosts = { [a]: fakeHost('host-a'), [b]: fakeHost('host-b') };
  const native = { paired: false };
  const controls = {};
  const send = async (method, path, body) => {
    if (path === '/native/status') return { ...native };
    if (path === '/native/pair') {
      Object.assign(native, { paired: true, fingerprint: body.fingerprint });
      return { ...native };
    }
    if (path === '/native/unpair') { native.paired = false; return {}; }
    if (controls.offline) throw new RequestError(0, { error: 'unreachable' });
    if (!native.paired || controls.revoked) throw new RequestError(401, { error: 'unpair' });
    const h = hosts[native.fingerprint];
    if (path === '/api/state') return structuredClone({
      hostId: h.hostId, plan: h.plan, planVersion: h.planVersion, entries: [...h.entries.values()],
      tombstones:Object.fromEntries(h.tombstones),undoTombstones:Object.fromEntries(h.undoTombstones),supportsRecovery:!controls.legacy,
      ...(!controls.legacy?{deletedImportMatches:Object.fromEntries(h.deletedMatches),supportsPlanMutationIds:true,supportsRemovalReview:!controls.legacyReview}:{}),
    });
    if (path === '/api/import') {
      (controls.batchSizes ||= []).push(body.entries.length);
      if (controls.legacy) throw new RequestError(403,{error:'Desktop-only operation'});
      assert.ok(new TextEncoder().encode(JSON.stringify(body)).length <= 65536);
      if(controls.legacyReview) assert.ok(!('removalReviews' in body));
      const receipts = [];
      for (const [i,entry] of body.entries.entries()) {
        try {
          const reply = await send('PUT','/api/entries/'+entry.id,{entry,baseVersion:0,mutationId:body.mutationIds?.[i],
            ...(body.removalReviews?{removalReview:body.removalReviews[i]}:{})});
          receipts.push({id:entry.id,status:200,...reply});
        } catch (error) {
          if (error.status !== 409) throw error;
          receipts.push({id:entry.id,status:409,...error.data});
        }
      }
      if (controls.dropBatch) { controls.dropBatch=false; throw new RequestError(0,{error:'reply lost'}); }
      return {receipts};
    }
    if (path === '/api/plan') {
      if (body.mutationId && h.planVersion>0 && [h.planVersion,h.planVersion-1].includes(body.baseVersion) && isDeepStrictEqual(body.plan,h.plan))
        return {version:h.planVersion,existing:body.mutationId!==h.planMutation};
      if (body.baseVersion !== h.planVersion) throw new RequestError(409, { error: 'newer plan', version: h.planVersion });
      h.planMutation=body.mutationId; h.plan = structuredClone(body.plan); return { version: ++h.planVersion };
    }
    assert.match(path, /^\/api\/(entries|restore)\//);
    if(controls.beforeWrite && method==='PUT') {
      const hook=controls.beforeWrite; delete controls.beforeWrite;await hook();
    }
    const id = path.split('/').pop(), entry = h.entries.get(id);
    const tombstone = h.tombstones.get(id);
    let version = entry?.version || tombstone || 0;
    const matched=!!body.mutationId && body.mutationId===h.mutations.get(id);
    if (version === body.baseVersion + 1 && (!body.undoOf || matched) &&
        (method === 'PUT' ? sameEntry({ ...body.entry, version },entry) : tombstone))
      return { version, existing:!!body.mutationId && !matched };
    if (!!tombstone!==path.startsWith('/api/restore/') || version !== body.baseVersion ||
      ((body.undoOf || body.restoreOf) && (body.undoOf || body.restoreOf)!==h.mutations.get(id))) throw new RequestError(409, { error: 'newer entry', version, deleted: !!tombstone });
    if(controls.legacyReview || controls.legacy) assert.ok(!('removalReview' in body));
    else if(method==='PUT' && (!version || body.restoreOf) && (body.entry.statementMatch || /^(imp|plaid)-/.test(id))) {
      const match=body.entry.statementMatch||await statementMatch(body.entry);
      const pairs=[...h.deletedMatches].filter(([,v])=>v===match).map(([key])=>key+':'+h.tombstones.get(key));
      const required=pairs.length?reviewHash(pairs):'';
      if(required && required!==body.removalReview)
        throw new RequestError(409,{error:'Review the manual deletion.',version,deleted:!!tombstone,removalReview:required});
    }
    version++;
    h.mutations.set(id,body.mutationId);h.undoTombstones.delete(id);
    h.deletedMatches.delete(id);
    if (method === 'PUT') {h.entries.set(id, { ...body.entry, version });h.tombstones.delete(id);}
    else { h.entries.delete(id); h.tombstones.set(id, version); }
    if (body.undoOf) h.undoTombstones.set(id,{version,mutationId:body.mutationId});
    else if (method==='DELETE' && !controls.legacy && entry) h.deletedMatches.set(id,entry.statementMatch||await statementMatch(entry));
    if (controls.dropReply) { controls.dropReply = false; throw new RequestError(0, { error: 'connection reset' }); }
    return { version };
  };
  const create = () => {
    const client = new LedgerClient({ send, store, platform: 'android', win: null });
    // Tests drive the same public sync operation explicitly.
    client.schedule = () => {};
    return client;
  };
  return { store, create, send, a, b, hosts, native, controls };
}

test('local expenses and plan survive closing an unpaired phone, then join the first computer', async () => {
  const h = harness(), first = h.create();
  await first.init();
  const saved = await first.saveEntry(sample());
  assert.equal(first.snapshot().status, 'local');
  await first.savePlan({ ...first.snapshot().plan, cutCents: 625, accountType: 'roth' }, 0);
  const reopened = h.create();
  await reopened.init();
  assert.equal(reopened.snapshot().pending, 2);
  assert.equal(reopened.snapshot().entries[0].id, saved.id);
  await reopened.pair({ fingerprint: h.a });
  assert.equal(reopened.snapshot().pending, 0);
  assert.equal(h.hosts[h.a].entries.get(saved.id).amountCents, 625);
  assert.equal(h.hosts[h.a].plan.accountType, 'roth');
});

test('offline and revoked credentials preserve the outbox, including after restart', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({ fingerprint: h.a });
  h.controls.offline = true;
  await c.saveEntry(sample()); await c.sync();
  assert.equal(c.snapshot().status, 'offline');
  const next = h.create(); await next.init();
  h.controls.offline = false; h.controls.revoked = true;
  await next.sync(); assert.equal(next.snapshot().status, 'locked');
  assert.equal(next.snapshot().pending, 1);
  h.controls.revoked = false; await next.sync();
  assert.equal(next.snapshot().pending, 0); assert.equal(h.hosts[h.a].entries.size, 1);
});

test('lost acknowledgement plus subsequent offline edits replay exactly once across restarts', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({ fingerprint: h.a });
  const first = await c.saveEntry(sample());
  h.controls.dropReply = true; await c.sync();
  assert.equal(c.snapshot().pending, 1);
  assert.equal(h.hosts[h.a].entries.get(first.id).version, 1);
  await c.saveEntry({ ...first, label: 'Jasmine milk tea' });
  const next = h.create(); await next.init(); await next.sync();
  assert.equal(next.snapshot().pending, 0);
  assert.equal(h.hosts[h.a].entries.get(first.id).version, 2);
  assert.equal(h.hosts[h.a].entries.size, 1);
});

test('same record conflict retains both versions and unrelated entries sync', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({ fingerprint: h.a });
  const original = await c.saveEntry(sample()); await c.sync();
  await c.saveEntry({ ...original, label: 'My change' });
  await c.saveEntry(sample({ label: 'Bus fare' }));
  await h.send('PUT', '/api/entries/' + original.id, { entry: { ...original, label: 'Other change' }, baseVersion: 1 });
  await c.sync();
  const [conflict] = c.snapshot().conflicts;
  assert.equal(c.snapshot().status, 'conflict');
  assert.equal(c.snapshot().pending, 1);
  assert.equal(conflict.local.label, 'My change'); assert.equal(conflict.remote.label, 'Other change');
  assert.equal(h.hosts[h.a].entries.size, 2);
  await c.resolveConflict(conflict.id, 'local'); await c.sync();
  assert.equal(h.hosts[h.a].entries.get(original.id).version, 3);
  assert.equal(h.hosts[h.a].entries.get(original.id).label, 'My change');
});

test('restoring an independently deleted record uses a new identifier', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({ fingerprint: h.a });
  const row = await c.saveEntry(sample()); await c.sync();
  await h.send('DELETE', '/api/entries/' + row.id, { baseVersion: 1 });
  await c.saveEntry({ ...row, label: 'Restore me' }); await c.sync();
  const conflict = c.snapshot().conflicts[0];
  assert.equal(conflict.remote, null);
  await c.resolveConflict(conflict.id, 'local'); await c.sync();
  assert.equal(c.snapshot().entries.length, 1);
  assert.notEqual(c.snapshot().entries[0].id, row.id);
  assert.equal(h.hosts[h.a].tombstones.get(row.id), 2);
});

test('retaining the remote plan clears all dependent local versions', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({ fingerprint: h.a });
  const plan = c.snapshot().plan;
  await c.savePlan({ ...plan, cutCents: 1000 }, 0); await c.savePlan({ ...plan, cutCents: 1500 }, 1);
  await h.send('PUT', '/api/plan', { plan: { ...plan, cutCents: 2000 }, baseVersion: 0 });
  await c.sync();
  assert.equal(c.snapshot().conflicts[0].local.cutCents, 1500);
  await c.resolveConflict('plan', 'remote'); await c.sync();
  assert.equal(c.snapshot().pending, 0);
  assert.equal(c.snapshot().plan.cutCents, 2000);
});

test('cached financial records never travel to a second computer, including changes made while unpaired', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({ fingerprint: h.a });
  await c.saveEntry(sample()); await c.sync(); await c.unpair();
  await c.saveEntry(sample({ label: 'Private to A' }));
  await c.pair({ fingerprint: h.b });
  assert.equal(c.snapshot().entries.length, 0);
  assert.equal(h.hosts[h.b].entries.size, 0);
  await c.pair({ fingerprint: h.a });
  assert.equal(c.snapshot().entries.length, 2); assert.equal(h.hosts[h.a].entries.size, 2);
});

test('restored or replaced server identity cannot receive pending changes', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({ fingerprint: h.a });
  h.hosts[h.a].hostId = 'different-ledger';
  await c.saveEntry(sample()); await c.sync();
  assert.equal(c.snapshot().status, 'error'); assert.equal(h.hosts[h.a].entries.size, 0);
  assert.equal(c.snapshot().pending, 1);
});

test('atomic local transactions reject stale forms and preserve unrelated edits across windows', async () => {
  const h = harness(), a = h.create(), b = h.create();
  await a.init(); await b.init();
  const row = await a.saveEntry(sample()); await b.refreshCache();
  await a.saveEntry({ ...row, label: 'Edited in first window' });
  await assert.rejects(b.saveEntry({ ...row, label: 'Stale form' }), /changed/);
  await b.saveEntry(sample({ label: 'Independent' })); await a.refreshCache();
  assert.equal(a.snapshot().entries.length, 2);
  assert.equal(a.snapshot().entries.find(x => x.id === row.id).label, 'Edited in first window');
});

test('invalid or non-durable edits never appear as saved', async () => {
  const h = harness(), c = h.create();
  await c.init();
  await assert.rejects(c.saveEntry(sample({ date: '2026-02-30' })), /valid date/);
  await assert.rejects(c.saveEntry(sample({ amountCents: 1.1 })), /positive amount/);
  await assert.rejects(c.savePlan({ ...c.snapshot().plan, years: 101 }), /years/);
  h.store.quotaExceeded = true;
  await assert.rejects(c.saveEntry(sample()), /Storage/);
  assert.equal(c.snapshot().pending, 0); assert.equal(c.snapshot().entries.length, 0);
});

test('batch import validates atomically, ignores duplicate IDs, and syncs across acknowledgement batches', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({fingerprint:h.a});
  const entries = Array.from({length:70}, (_,i) => sample({id:'bank-'+i, label:'Receipt '+i}));
  await assert.rejects(c.importEntries([entries[0], sample()]), /ID/);
  assert.equal(c.snapshot().pending,0);
  assert.equal(await c.importEntries([...entries, entries[0]]),70);
  assert.equal(await c.importEntries(entries),0);
  const first = c.snapshot().entries.find(e=>e.id==='bank-4');
  await c.saveEntry({...first, amountCents:375}); await c.sync();
  assert.equal(c.snapshot().pending,0);
  assert.equal(h.hosts[h.a].entries.size,70);
  assert.equal(h.hosts[h.a].entries.get(first.id).amountCents,375);
  assert.equal(h.hosts[h.a].entries.get(first.id).version,2);
  assert.deepEqual(h.controls.batchSizes,[32,32,6]);
});

test('batched creates enforce UTF-8 body cap and replay a lost acknowledgement without duplicates', async () => {
  const h = harness(), c = h.create();
  await c.init(); await c.pair({fingerprint:h.a});
  const rows = Array.from({length:20}, (_,i) => sample({id:'statement-'+i,note:'🍵'.repeat(2000)}));
  await c.importEntries(rows);
  h.controls.dropBatch = true;
  await c.sync(); assert.equal(c.snapshot().pending,20);
  assert.equal(c.snapshot().status,'offline'); assert.equal(h.hosts[h.a].entries.size,7);
  const next=h.create(); await next.init(); await next.sync();
  assert.equal(h.hosts[h.a].entries.size,20); assert.equal(next.snapshot().pending,0);
  assert.deepEqual(h.controls.batchSizes,[7,7,7,6]);
});

test('a legacy paired host falls back to individual creates without dropping later edits', async () => {
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  h.controls.legacy=true;
  await c.importEntries(Array.from({length:40},(_,i)=>sample({id:'old-'+i})));
  await c.sync();
  assert.deepEqual(h.controls.batchSizes,[32]);assert.equal(h.hosts[h.a].entries.size,40);assert.equal(c.snapshot().pending,0);
});

test('mixed batch receipts persist successes while independently resolving a tombstone and an ID collision', async () => {
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const a=sample({id:'tombstone'}), b=sample({id:'collision'});
  await h.send('PUT','/api/entries/'+a.id,{entry:a,baseVersion:0});
  await h.send('DELETE','/api/entries/'+a.id,{baseVersion:1});
  await h.send('PUT','/api/entries/'+b.id,{entry:{...b,label:'Remote item'},baseVersion:0});
  await c.importEntries([a,b,sample({id:'new-row',amountCents:500})]);await c.sync();
  const state=c.snapshot();
  assert.equal(state.pending,2);assert.equal(state.conflicts.length,2);assert.equal(state.status,'conflict');
  assert.equal(h.hosts[h.a].entries.get('new-row').version,1);assert.ok(!h.hosts[h.a].entries.has(a.id));
});

test('backup restore handles a locally queued delete, preserves ID and local edits, and replays a lost receipt', async () => {
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const one=await c.saveEntry(sample()), two=await c.saveEntry(sample({label:'Bus'}));await c.sync();
  await c.deleteEntry(one.id,one.version);
  assert.deepEqual(c.snapshot().tombstones,{[one.id]:2});
  assert.deepEqual(await c.restoreEntries([one,two]),{added:0,restored:1,skipped:1});
  assert.deepEqual(await c.restoreEntries([one,two]),{added:0,restored:0,skipped:2});
  h.controls.dropReply=true;await c.sync();
  const next=h.create();await next.init();await next.sync();
  assert.equal(next.snapshot().pending,0);assert.equal(next.snapshot().conflicts.length,0);
  assert.equal(h.hosts[h.a].entries.get(one.id).version,3);
  await h.send('DELETE','/api/entries/'+two.id,{baseVersion:1});
  await next.sync();
  assert.equal(next.snapshot().tombstones[two.id],2);
  assert.deepEqual(await next.restoreEntries([one,two]),{added:0,restored:1,skipped:1});
  h.controls.dropReply=true;await next.sync();await next.sync();
  assert.equal(h.hosts[h.a].entries.get(two.id).version,3);
  assert.deepEqual(await next.restoreEntries([one,two]),{added:0,restored:0,skipped:2});
});

test('statement receipts distinguish queued from saved and durable undo can be retried then reimported', async () => {
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const rows=[sample({id:'stmt-a'}), sample({id:'stmt-b'})];
  assert.equal(await c.importEntries(rows,{name:'January.csv'}),2);
  assert.equal(c.snapshot().lastImport.queued,2);
  await c.sync();assert.equal(c.snapshot().lastImport.saved,2);assert.equal(c.snapshot().lastImport.eligible,2);
  const reopened=h.create();await reopened.init();
  assert.equal(reopened.snapshot().lastImport.name,'January.csv');
  h.controls.offline=true;
  const id=reopened.snapshot().lastImport.id;
  assert.deepEqual(await reopened.undoLastImport(id),{removed:2,skipped:0});
  assert.equal(reopened.snapshot().lastImport.undoQueued,2);assert.equal(reopened.snapshot().lastImport.undone,0);
  assert.deepEqual(await reopened.undoLastImport(id),{removed:0,skipped:0});
  h.controls.offline=false;h.controls.dropReply=true;
  await reopened.sync();await reopened.sync();
  assert.equal(reopened.snapshot().lastImport.undone,2);assert.equal(reopened.snapshot().entries.length,0);
  assert.equal(await reopened.importEntries(rows,{name:'January.csv'}),2);
  await reopened.sync();assert.equal(reopened.snapshot().lastImport.saved,2);
  assert.equal(h.hosts[h.a].entries.get('stmt-a').version,3);
  assert.equal(await reopened.importEntries(rows,{name:'January.csv'}),0);
});

test('undo preserves edits and deletes by other devices, and identical preexisting transactions never become undo-owned', async () => {
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const a=sample({id:'remote-edited'}), b=sample({id:'remote-deleted'}), copy=sample({id:'identical'}), local=sample({id:'unedited'});
  const canonical={...copy,note:''};
  await h.send('PUT','/api/entries/'+copy.id,{entry:canonical,baseVersion:0,mutationId:'other-owner'});
  await c.importEntries([a,b,copy,local],{name:'Mixed.csv'});await c.sync();
  assert.equal(c.snapshot().lastImport.saved,3);assert.equal(c.snapshot().lastImport.skipped,1);
  await h.send('PUT','/api/entries/'+a.id,{entry:{...a,label:'Updated elsewhere'},baseVersion:1});
  await h.send('DELETE','/api/entries/'+b.id,{baseVersion:1,mutationId:'separate-delete'});
  await c.undoLastImport(c.snapshot().lastImport.id);await c.sync();
  const result=c.snapshot().lastImport;
  assert.equal(result.undone,1);assert.equal(result.skipped,3);assert.equal(c.snapshot().conflicts.length,0);
  assert.equal(h.hosts[h.a].entries.get(a.id).label,'Updated elsewhere');
  assert.ok(h.hosts[h.a].entries.has(copy.id));
  assert.equal(await c.importEntries([a,b,copy,local],{name:'Mixed.csv'}),1);
  await c.sync();assert.ok(!h.hosts[h.a].entries.has(b.id));
});

test('undo issued before the original import receipt cannot delete preexisting or competing data on first sync', async () => {
  const h=harness(),c=h.create();await c.init();
  const rows=[sample({id:'queued-owned'}),sample({id:'queued-other'}),sample({id:'queued-conflict'})];
  await c.importEntries(rows,{name:'First.csv'});
  await c.undoLastImport(c.snapshot().lastImport.id);
  const next=h.create();await next.init();
  assert.equal(next.snapshot().lastImport.undoQueued,3);
  h.hosts[h.a].entries.set('queued-other',{...rows[1],note:'',version:1});
  h.hosts[h.a].entries.set('queued-conflict',{...rows[2],label:'Different',note:'',version:1});
  await next.pair({fingerprint:h.a});
  assert.equal(next.snapshot().lastImport.undone,1);assert.equal(next.snapshot().lastImport.skipped,2);
  assert.equal(next.snapshot().pending,0);assert.equal(next.snapshot().conflicts.length,0);
  assert.deepEqual([...h.hosts[h.a].entries.keys()].sort(),['queued-conflict','queued-other']);
});

test('partial plan saves retain targets and recurring templates across offline edits and explicit clearing', async () => {
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const rule={id:'rent',kind:'expense',label:'Rent',category:'housing',amountCents:50000,day:1,startMonth:'2026-12'};
  await c.savePlan({monthlyLimits:{coffee:1000},recurringEntries:[rule]},0);
  await c.savePlan({years:30},1);
  const next=h.create();await next.init();
  assert.deepEqual(next.snapshot().plan.monthlyLimits,{coffee:1000});assert.deepEqual(next.snapshot().plan.recurringEntries,[rule]);
  await next.sync();assert.deepEqual(h.hosts[h.a].plan.monthlyLimits,{coffee:1000});
  await assert.rejects(next.savePlan({monthlyLimits:{income:4000}},2),/targets/);
  await assert.rejects(next.savePlan({recurringEntries:[{...rule,day:32}]},2),/recurring/);
  await next.savePlan({monthlyLimits:{},recurringEntries:[]},2);await next.sync();
  assert.deepEqual(h.hosts[h.a].plan.monthlyLimits,{});assert.deepEqual(h.hosts[h.a].plan.recurringEntries,[]);
});

test('atomic backup restore receipts account for exact rows and plan even after choosing Windows or editing later',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const deleted=await c.saveEntry(sample({id:'deleted',label:'Old receipt'}));await c.sync();
  await c.deleteEntry(deleted.id,1);await c.sync();
  const fresh=sample({id:'new',label:'Restored expense'});
  await assert.rejects(c.restoreBackup([fresh],{plan:{years:18},planVersion:9}),/plan changed/);
  assert.equal(c.snapshot().pending,0);assert.equal(c.snapshot().lastRestore,null);
  const receipt=await c.restoreBackup([fresh,deleted],{name:'June backup',plan:{years:18},planVersion:0,workspaceId:c.scope,expectedTombstones:c.snapshot().tombstones});
  assert.equal(receipt.total,3);assert.equal(receipt.queued,3);assert.equal(receipt.planQueued,true);
  await h.send('PUT','/api/restore/deleted',{entry:{...deleted,label:'Changed on Windows'},baseVersion:2});
  await h.send('PUT','/api/plan',{baseVersion:0,plan:{...c.snapshot().plan,years:7}});
  await c.sync();
  assert.equal(c.snapshot().lastRestore.conflicts,2);assert.equal(c.snapshot().lastRestore.acknowledged,1);
  const view=c.snapshot();for(const conflict of view.conflicts)await c.resolveConflict(conflict.id,'remote',conflict.version);
  await c.sync();assert.equal(c.snapshot().status,'synced');
  const n=h.create();await n.init();
  const stable=n.getRestoreReceipt(receipt.id);
  assert.equal(stable.keptWindows,2);assert.equal(stable.acknowledged,1);assert.equal(stable.queued,0);
  await n.saveEntry(sample({id:'unrelated'}));
  assert.deepEqual(n.getRestoreReceipt(receipt.id),stable);
  await n.saveEntry({...n.snapshot().entries.find(e=>e.id===fresh.id),amountCents:999});
  await n.sync();assert.equal(n.getRestoreReceipt(receipt.id).changed,1);assert.equal(n.getRestoreReceipt(receipt.id).acknowledged,0);
  assert.equal(n.snapshot().plan.years,7);
});

test('receipt survives lost acknowledgement, unrelated restores and rebasing a chosen backup value',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const a=sample({id:'restore-one'}),b=sample({id:'restore-two'});
  const first=await c.restoreBackup([a]);
  h.controls.dropReply=true;await c.sync();
  assert.equal(c.getRestoreReceipt(first.id).acknowledged,0);
  const n=h.create();await n.init();
  const second=await n.restoreBackup([b]);
  await h.send('PUT','/api/entries/'+b.id,{baseVersion:0,entry:{...b,label:'Financial record on Windows'}});
  await n.sync();
  assert.equal(n.getRestoreReceipt(first.id).acknowledged,1);
  assert.equal(n.getRestoreReceipt(second.id).conflicts,1);
  const [conflict]=n.snapshot().conflicts;
  await n.resolveConflict(conflict.id,'local',conflict.version);
  assert.equal(n.getRestoreReceipt(second.id).queued,1);assert.equal(n.getRestoreReceipt(second.id).acknowledged,0);
  await n.sync();assert.equal(n.getRestoreReceipt(second.id).acknowledged,1);
  assert.equal(n.getRestoreReceipt(second.id).items[0].version,2);
  assert.equal(n.snapshot().entries.find(e=>e.id===b.id).label,b.label);
});

test('recovery archive retains old offline deletes and plan with no cross-ledger writes after same-pin identity rotation',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const entry=await c.saveEntry(sample({id:'old-only'}));await c.sync();
  const old=c.snapshot().workspaceId;
  await c.deleteEntry(entry.id,1);await c.savePlan({years:15},0);
  await c.unpair();
  h.hosts[h.a]=fakeHost('replacement-under-same-certificate');
  await c.pair({fingerprint:h.a});
  assert.notEqual(c.snapshot().workspaceId,old);assert.equal(c.snapshot().pending,0);assert.equal(c.snapshot().plan.years,20);
  assert.deepEqual(h.hosts[h.a].entries.size,0);
  const [archive]=await c.recoveryWorkspaces();assert.equal(archive.id,old);assert.equal(archive.pending,2);
  const r=await c.exportRecovery(old);assert.equal(r.format,'daymark-workspace-recovery');assert.equal(r.entries.length,0);
  assert.deepEqual(r.pendingOperations.map(x=>x.operation),['delete','plan']);assert.equal(r.pendingOperations[0].before.label,'Milk tea');
  assert.equal(r.pendingOperations[0].value,null);assert.equal(r.pendingOperations[1].before.years,20);assert.equal(r.pendingOperations[1].value.years,15);
  const restored=h.create();await restored.init();await restored.sync();assert.equal((await restored.exportRecovery(old)).pendingOperations.length,2);
  assert.equal(restored.snapshot().plan.years,20);await assert.rejects(restored.exportRecovery('active:android'));
});

test('pre-upgrade workspaces survive migration: known same identity keeps its scope, unverified legacy edits are archived',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  await c.saveEntry(sample({id:'legacy'}));await c.sync();
  await c.saveEntry(sample({id:'queued'}));await c.unpair();
  const canonical=c.scope,legacy='android:'+h.a;
  const original=structuredClone(h.store.values.get(canonical));
  h.store.values.delete(canonical);h.store.values.set(legacy,original);h.store.values.set('active:android',{scope:legacy});
  Object.assign(h.native,{paired:true,fingerprint:h.a,hostId:'host-a'});
  const n=h.create();await n.init();assert.equal(n.scope,legacy);assert.equal(n.snapshot().pending,1);
  // Another legacy store had a pin but had never completed a state GET, so
  // its edits cannot be proven to belong to the newly served host.
  original.hostId=null;h.store.values.set(legacy,original);
  const fresh=h.create();await fresh.init();await fresh.sync();
  assert.notEqual(fresh.scope,legacy);assert.equal(h.hosts[h.a].entries.has('queued'),false);
  assert.equal((await fresh.exportRecovery(legacy)).pendingOperations[0].id,'queued');
});

test('preview deletion flags agree with the atomic importer for manual and undo tombstones, including offline operations',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const manual=await c.saveEntry(sample({id:'manual-delete'}));await c.sync();
  await c.importEntries([sample({id:'undone',amountCents:500})],{name:'test.csv'});await c.sync();
  await c.deleteEntry(manual.id,1);await c.undoLastImport(c.snapshot().lastImport.id);
  for (const settle of [false,true]) {
    if(settle)await c.sync();
    assert.deepEqual(c.snapshot().manuallyDeletedIds,['manual-delete']);assert.deepEqual(c.snapshot().undoRestorableIds,{undone:2});
  }
  assert.equal(await c.importEntries([sample({id:'manual-delete'}),sample({id:'undone',amountCents:500})]),1);
  await c.sync();assert.deepEqual(c.snapshot().manuallyDeletedIds,['manual-delete']);assert.deepEqual(c.snapshot().undoRestorableIds,{});
});

test('legacy unscoped caches with unknown ownership remain exportable and never travel to a new pairing',async()=>{
  const h=harness(),prior=h.create();await prior.init();
  const old=h.store.values.get('android:first-device-ledger');
  old.entries['entry:historic']={...sample({id:'historic'}),note:'',version:1};
  const next=h.create();await next.init();await next.pair({fingerprint:h.b});
  assert.equal(next.snapshot().entries.length,0);assert.equal(h.hosts[h.b].entries.size,0);
  const drafts=await next.recoveryWorkspaces();
  assert.equal(drafts[0].id,'android:first-device-ledger');
  assert.equal((await next.exportRecovery(drafts[0].id)).entries[0].id,'historic');
});

test('statement identity survives edits, offline manual deletion, retry, and remote metadata handoff',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const raw=sample({id:'statement-origin'});
  const hash=await statementMatch(raw), imported={...raw,label:'My custom name',statementMatch:hash};
  await c.importEntries([imported],{name:'February.csv'});await c.sync();
  const edit={...c.snapshot().entries[0],label:'Second name'};delete edit.statementMatch;
  const saved=await c.saveEntry(edit);assert.equal(saved.statementMatch,hash);
  await assert.rejects(c.saveEntry({...saved,statementMatch:'a'.repeat(64)}),/cannot be changed/);
  await assert.rejects(c.saveEntry({...saved,statementMatch:'BAD'}),/fingerprint/);
  await c.sync();assert.equal(h.hosts[h.a].entries.get(raw.id).statementMatch,hash);
  await c.deleteEntry(raw.id,saved.version);
  assert.deepEqual(c.snapshot().deletedImportMatches,{[raw.id]:hash});
  assert.equal(c.snapshot().pendingDeletedEntries.length,0);
  h.controls.dropReply=true;await c.sync();
  const next=h.create();await next.init();
  assert.equal(next.snapshot().deletedImportMatches[raw.id],hash);await next.sync();
  assert.equal(next.snapshot().pending,0);assert.equal(next.snapshot().deletedImportMatches[raw.id],hash);
  // An independent local database learns only the compact tombstone from Windows.
  const independent=new LedgerClient({platform:'android',send:h.send,win:null,store:new MemoryStore()});
  independent.schedule=()=>{};await independent.init();await independent.sync();
  assert.equal(independent.snapshot().deletedImportMatches[raw.id],hash);
  await next.restoreEntries([imported]);await next.sync();await independent.sync();
  assert.deepEqual(independent.snapshot().deletedImportMatches,{});
});

test('old Windows hosts receive their supported schema while local fingerprints survive reload/acknowledgement',async()=>{
  const h=harness(),c=h.create();h.controls.legacy=true;await c.init();await c.pair({fingerprint:h.a});
  const entry=sample({id:'older-server'}),hash=await statementMatch(entry);
  await c.importEntries([{...entry,label:'Custom name',statementMatch:hash},sample({id:'untracked'})]);await c.sync();
  assert.equal(h.hosts[h.a].entries.get(entry.id).statementMatch,undefined);
  assert.equal(c.snapshot().entries.find(e=>e.id===entry.id).statementMatch,hash);
  await c.deleteEntry(entry.id,1);await c.sync();
  const reopened=h.create();await reopened.init();await reopened.sync();
  assert.equal(reopened.snapshot().deletedImportMatches[entry.id],hash);
});

test('legacy queued manual deletions expose before-values until hashed, and fresh undo tombstones never appear as manual matches',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const a=await c.saveEntry(sample({id:'before-value'}));await c.sync();
  await c.deleteEntry(a.id,1);
  // Simulate a pre-fingerprint outbox, including restored tabs after upgrade.
  delete h.store.values.get(c.scope).queue[0].deletedMatch;
  await c.refreshCache();
  assert.equal(c.snapshot().pendingDeletedEntries[0].id,a.id);assert.deepEqual(c.snapshot().deletedImportMatches,{});
  await c.sync();assert.deepEqual(c.snapshot().pendingDeletedEntries,[]);
  assert.equal(c.snapshot().deletedImportMatches[a.id],await statementMatch(a));
  const b=sample({id:'undo-me'});const match=await statementMatch(b);
  await c.importEntries([{...b,statementMatch:match}],{name:'May.csv'});await c.sync();await c.undoLastImport(c.snapshot().lastImport.id);
  assert.equal(c.snapshot().deletedImportMatches[b.id],undefined);await c.sync();assert.equal(c.snapshot().deletedImportMatches[b.id],undefined);
});

test('commit rejects unreviewed manual deletion signatures atomically and respects a reviewed repeat group',async()=>{
  const h=harness(),a=h.create(),b=h.create();await a.init();await b.init();
  const raw=sample({id:'first-statement'}),hash=await statementMatch(raw);
  const first=await a.saveEntry({...raw,statementMatch:hash});await b.refreshCache();
  const reviewed=b.snapshot().deletedImportMatches;
  await a.deleteEntry(first.id,first.version);
  const repeats=['new-id','second-repeat'].map(id=>({...raw,id,statementMatch:hash}));
  await assert.rejects(b.importEntries(repeats,{name:'Overlap.csv',manualDeletionMatches:reviewed}),e=>e.code==='IMPORT_DELETIONS_CHANGED');
  await b.refreshCache();assert.equal(b.snapshot().entries.length,0);
  assert.equal(await b.importEntries(repeats,{name:'Overlap.csv',manualDeletionMatches:b.snapshot().deletedImportMatches}),2);
});

test('automatic identical restores remain distinct from explicit Windows choices and later edits update affected receipts',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const a=sample({id:'same-value'}),plan={...c.snapshot().plan,years:44};
  const r=await c.restoreBackup([a],{name:'Already there',plan,planVersion:0});
  await h.send('PUT','/api/entries/'+a.id,{entry:{...a,note:''},baseVersion:0,mutationId:'other-device'});
  await h.send('PUT','/api/plan',{plan,baseVersion:0,mutationId:'other-plan'});
  await c.sync();assert.equal(c.getRestoreReceipt(r.id).alreadyOnWindows,2);assert.equal(c.getRestoreReceipt(r.id).keptWindows,0);
  const next=h.create();await next.init();assert.equal(next.getRestoreReceipt(r.id).acknowledged,0);
  await next.saveEntry({...next.snapshot().entries[0],amountCents:155});await next.savePlan({years:32},1);await next.sync();
  assert.equal(next.getRestoreReceipt(r.id).alreadyOnWindows,0);assert.equal(next.getRestoreReceipt(r.id).changed,2);
});

test('an automatic same-plan match consuming no version preserves dependent locally queued edits',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  await c.savePlan({years:33},0);await c.sync();
  const receipt=await c.restoreBackup([],{plan:c.snapshot().plan,planVersion:1});
  await c.savePlan({years:34},2);await c.savePlan({years:35},3);await c.sync();
  assert.equal(c.snapshot().pending,0);assert.equal(c.snapshot().conflicts.length,0);
  assert.equal(c.snapshot().plan.years,35);assert.equal(c.snapshot().planVersion,3);
  assert.equal(c.getRestoreReceipt(receipt.id).changed,1);
});

test('an old backup restored offline retains the manual tombstone fingerprint across another queued edit and deletion',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const source=sample({id:'imp-from-statement'}),match=await statementMatch(source);
  await c.importEntries([{...source,label:'Corrected receipt',statementMatch:match}]);await c.sync();
  await c.deleteEntry(source.id,1);await c.sync();
  await c.restoreEntries([{...source,label:'Different legacy backup label'}]);
  const restored=c.snapshot().entries[0];assert.equal(restored.statementMatch,match);
  const edit={...restored,label:'Renamed during restore'};delete edit.statementMatch;
  await c.saveEntry(edit);await c.deleteEntry(source.id,4);
  assert.equal(c.snapshot().deletedImportMatches[source.id],match);
  await c.sync();assert.equal(c.snapshot().deletedImportMatches[source.id],match);
});

async function createManual(h,id,overrides={}) {
  const entry=sample({id,...overrides});
  await h.send('PUT','/api/entries/'+id,{entry,baseVersion:0});
  return entry;
}

test('offline batch checkpoints each row, hides a rejected expense, and durably skips it without touching its sibling',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const source=await createManual(h,'manual-A',{amountCents:1234});await c.sync();
  h.controls.offline=true;
  const candidate={...source,id:'imp-held'},sibling=sample({id:'imp-sibling',amountCents:784});
  await c.importEntries([candidate,sibling],{name:'May.csv',manualDeletionMatches:{},manualDeletionVersions:{}});
  const manifest=c.snapshot().lastImport.id;
  const next=h.create();await next.init();
  h.controls.offline=false;
  h.controls.beforeWrite=()=>h.send('DELETE','/api/entries/'+source.id,{baseVersion:1});
  await next.sync();
  assert.deepEqual(next.snapshot().entries.map(e=>e.id),[sibling.id]);
  assert.deepEqual(h.controls.batchSizes,[2]);assert.equal(next.snapshot().lastImport.saved,1);
  const conflict=next.snapshot().conflicts[0];
  assert.equal(conflict.id,'entry:'+candidate.id);assert.equal(conflict.removalHold,true);
  assert.equal(conflict.local.amountCents,1234);assert.equal(conflict.deleted,false);
  assert.equal(conflict.removalReview,reviewHash(['manual-A:2']));assert.deepEqual(conflict.removals,[{id:source.id,version:2}]);
  const reopened=h.create();await reopened.init();
  assert.equal(reopened.snapshot().lastImport.conflicts,1);assert.equal(reopened.snapshot().pending,1);
  await assert.rejects(reopened.resolveConflict(conflict.id,'remote',conflict.version),/changed/);
  await reopened.resolveConflict(conflict.id,'remote',conflict.version,conflict.removalReview);await reopened.sync();
  assert.equal(reopened.snapshot().lastImport.skipped,1);assert.equal(reopened.snapshot().pending,0);
  assert.deepEqual(await reopened.undoLastImport(manifest),{removed:1,skipped:1});
  await reopened.sync();assert.equal(h.hosts[h.a].entries.size,0);
  assert.equal(h.hosts[h.a].tombstones.has(candidate.id),false);assert.equal(h.hosts[h.a].tombstones.get(source.id),2);
});

test('single-row decisions bind to all reviewed versions, replay exactly once, and preserve statement undo ownership',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  for(const id of ['first','second','third']) await createManual(h,id);
  await h.send('DELETE','/api/entries/first',{baseVersion:1});await c.sync();
  const review=c.snapshot(),candidate=sample({id:'imp-single'});
  await c.importEntries([candidate],{name:'Single.csv',manualDeletionMatches:review.deletedImportMatches,manualDeletionVersions:review.tombstones});
  const queued=(await c.exportRecovery(c.scope)).pendingOperations[0];
  assert.equal(queued.removalReview,reviewHash(['first:2']));
  h.controls.beforeWrite=()=>h.send('DELETE','/api/entries/second',{baseVersion:1});await c.sync();
  const original=c.snapshot().conflicts[0];assert.equal(original.removalReview,reviewHash(['first:2','second:2']));
  await c.resolveConflict(original.id,'local',original.version,original.removalReview);
  h.controls.beforeWrite=()=>h.send('DELETE','/api/entries/third',{baseVersion:1});await c.sync();
  const latest=c.snapshot().conflicts[0];
  assert.equal(latest.removalReview,reviewHash(['first:2','second:2','third:2']));assert.deepEqual(c.snapshot().entries,[]);
  await assert.rejects(c.resolveConflict(latest.id,'local',latest.version,original.removalReview),/removals changed/);
  await c.resolveConflict(latest.id,'local',latest.version,latest.removalReview);
  h.controls.dropReply=true;await c.sync();assert.equal(c.snapshot().pending,1);
  const reopened=h.create();await reopened.init();await reopened.sync();
  assert.equal(h.hosts[h.a].mutations.get(candidate.id),queued.opId);
  assert.equal(h.hosts[h.a].entries.get(candidate.id).version,1);assert.equal(reopened.snapshot().lastImport.saved,1);
  await reopened.undoLastImport(reopened.snapshot().lastImport.id);await reopened.sync();
  assert.equal(reopened.snapshot().lastImport.undone,1);assert.equal(h.hosts[h.a].tombstones.get(candidate.id),2);
});

test('a legacy reviewed queue checks current removals before fallback, preserves dependent edits, and leaves ordinary manual spending available',async()=>{
  const h=harness(),c=h.create();h.controls.legacyReview=true;await c.init();await c.pair({fingerprint:h.a});
  const row=await createManual(h,'original');await c.sync();
  const candidate={...row,id:'imp-pre-upgrade'};
  await c.importEntries([candidate],{name:'Legacy.csv'});
  const old=h.store.values.get(c.scope).queue[0];
  delete old.removalReview;delete old.value.statementMatch;
  await c.refreshCache();
  await c.saveEntry({...c.snapshot().entries.find(e=>e.id===candidate.id),label:'My edited merchant',amountCents:1200});
  await c.saveEntry(sample({id:'deliberate-manual'}));
  await h.send('DELETE','/api/entries/'+row.id,{baseVersion:1});
  const n=h.create();await n.init();await n.sync();
  const held=n.snapshot().conflicts[0];
  assert.equal(held.removalHold,true);assert.equal(held.local.label,'My edited merchant');
  assert.equal(held.local.amountCents,1200);assert.deepEqual(n.snapshot().entries.map(e=>e.id),['deliberate-manual']);
  await n.resolveConflict(held.id,'local',held.version,held.removalReview);await n.sync();
  const accepted=h.hosts[h.a].entries.get(candidate.id);
  assert.equal(accepted.version,2);assert.equal(accepted.amountCents,1200);
  assert.deepEqual(await n.undoLastImport(n.snapshot().lastImport.id),{removed:0,skipped:1});
  assert.equal(n.snapshot().lastImport.eligible,0);assert.equal(h.hosts[h.a].entries.has(candidate.id),true);
});

test('preview guard rejects a tombstone that changed version or disappeared, and conditionally restores undone IDs through review',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const candidate=sample({id:'imp-reviewed-undo'});
  await c.importEntries([candidate],{name:'Undo.csv'});await c.sync();
  await c.undoLastImport(c.snapshot().lastImport.id);await c.sync();
  const removed=await createManual(h,'manual-match');await h.send('DELETE','/api/entries/manual-match',{baseVersion:1});await c.sync();
  const options={name:'Undo.csv',manualDeletionMatches:c.snapshot().deletedImportMatches,manualDeletionVersions:c.snapshot().tombstones};
  await h.send('PUT','/api/restore/manual-match',{entry:removed,baseVersion:2});await c.sync();
  await assert.rejects(c.importEntries([candidate],options),e=>e.code==='IMPORT_DELETIONS_CHANGED');
  await h.send('DELETE','/api/entries/manual-match',{baseVersion:3});await c.sync();
  await assert.rejects(c.importEntries([candidate],options),e=>e.code==='IMPORT_DELETIONS_CHANGED');
  // A previous app's queue has no proof the new removal was reviewed.
  await c.importEntries([candidate],{name:'Undo.csv'});
  const before=(await c.exportRecovery(c.scope)).pendingOperations[0];
  assert.equal(before.operation,'restore');assert.ok(before.restoreOf);
  await c.sync();const held=c.snapshot().conflicts[0];
  assert.equal(held.deleted,true);assert.equal(held.version,2);assert.equal(held.removalReview,reviewHash(['manual-match:4']));
  await c.resolveConflict(held.id,'local',held.version,held.removalReview);await c.sync();
  assert.equal(h.hosts[h.a].entries.get(candidate.id).version,3);assert.equal(h.hosts[h.a].mutations.get(candidate.id),before.opId);
  assert.equal(c.snapshot().lastImport.saved,1);assert.equal(c.snapshot().lastImport.eligible,1);
});

test('historical ambiguous Windows restore outcomes have a neutral label after reload',async()=>{
  const h=harness(),c=h.create();await c.init();
  const receipt=await c.restoreBackup([sample({id:'old-kept'})]);
  const record=h.store.values.get(c.scope).restoreReceipts[receipt.id];
  record.items[0].state='keptWindows';delete record.items[0].explicitWindowsChoice;
  const reopened=h.create();await reopened.init();
  assert.equal(reopened.snapshot().lastRestore.keptWindows,0);
  assert.equal(reopened.snapshot().lastRestore.retainedOnWindows,1);
  assert.equal(reopened.snapshot().lastRestore.items[0].state,'retainedOnWindows');
});

test('an exact statement ID removed on Windows cannot be converted into a new purchase during conflict resolution',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const candidate=sample({id:'imp-same-id'});
  await c.importEntries([candidate],{name:'Old queue.csv'});
  await createManual(h,candidate.id);await h.send('DELETE','/api/entries/'+candidate.id,{baseVersion:1});
  await c.sync();const conflict=c.snapshot().conflicts[0];assert.equal(conflict.deleted,true);
  assert.equal(conflict.exactIdRemoved,true);assert.equal(conflict.importRejected,true);assert.equal(conflict.removalHold,false);
  assert.equal(conflict.local.amountCents,candidate.amountCents);assert.deepEqual(c.snapshot().entries,[]);
  assert.deepEqual(makeBackup(c.snapshot()).entries,[]);assert.equal(transactionCSV(c.snapshot()).includes('Milk tea'),false);
  await assert.rejects(c.resolveConflict(conflict.id,'local',conflict.version),/exact statement row was removed/);
  await c.resolveConflict(conflict.id,'remote',conflict.version);await c.sync();
  assert.equal(c.snapshot().lastImport.skipped,1);assert.equal(c.snapshot().entries.length,0);
  assert.equal(h.hosts[h.a].entries.size,0);assert.equal(h.hosts[h.a].tombstones.get(candidate.id),2);
});

test('a mixed exact-ID rejection checkpoints the tombstone before a failed final GET and projects only its accepted sibling',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const lost=sample({id:'imp-exact-lost',label:'Refused purchase',amountCents:1234});
  const sibling=sample({id:'imp-good',label:'Train fare',amountCents:897});
  await c.importEntries([lost,sibling],{name:'Mixed.csv'});
  await c.saveEntry({...c.snapshot().entries.find(e=>e.id===lost.id),label:'Locally renamed proposal',amountCents:1989});
  let failState=false;
  c.send=(method,path,...args)=>failState && path==='/api/state' ? Promise.reject(new RequestError(0,{error:'unreachable'})):h.send(method,path,...args);
  h.controls.beforeWrite=async()=>{
    await createManual(h,lost.id,lost);await h.send('DELETE','/api/entries/'+lost.id,{baseVersion:1});failState=true;
  };
  await c.sync();
  const verify=async(client)=>{
    const state=client.snapshot(),hold=state.conflicts[0];
    assert.deepEqual(state.entries.map(e=>[e.id,e.amountCents]),[[sibling.id,897]]);
    assert.equal(state.tombstones[lost.id],2);assert.equal(state.lastImport.conflicts,1);
    assert.equal(state.lastImport.eligible,1);assert.equal(state.lastImport.saved,1);
    assert.equal(hold.exactIdRemoved,true);assert.equal(hold.removalHold,false);assert.equal(hold.remote,null);
    assert.equal(hold.local.label,'Locally renamed proposal');assert.equal(hold.local.amountCents,1989);
    assert.deepEqual(makeBackup(state).entries.map(e=>e.id),[sibling.id]);
    assert.ok(transactionCSV(state).includes('Train fare'));assert.ok(!transactionCSV(state).includes('proposal'));
    const archive=await client.exportRecovery(client.scope);
    assert.deepEqual(archive.entries.map(e=>e.id),[sibling.id]);
    assert.deepEqual(archive.pendingOperations.map(op=>op.operation),['create','update']);
    assert.equal(archive.conflicts[hold.id].exactIdRemoved,true);
  };
  assert.equal(c.snapshot().status,'offline');await verify(c);
  const n=h.create();await n.init();await verify(n);await n.sync();await verify(n);
  assert.equal(n.snapshot().conflicts[0].version,2);
  await n.resolveConflict('entry:'+lost.id,'remote',2);await n.sync();
  assert.equal(n.snapshot().pending,0);assert.equal(n.snapshot().lastImport.skipped,1);
  assert.deepEqual(n.snapshot().entries.map(e=>e.id),[sibling.id]);assert.equal(n.snapshot().tombstones[lost.id],2);
});

test('existing pre-upgrade generic refusals mask stale live values and survive offline skip or undo without network reconciliation',async()=>{
  for (const choice of ['skip','undo']) {
    const h=harness(),c=h.create();await c.init();
    const proposal=sample({id:'imp-archived',label:'Attempt to revive'});
    await c.importEntries([proposal],{name:'Legacy.csv'});
    const stored=h.store.values.get(c.scope),key='entry:'+proposal.id;
    // Older clients could retain both an earlier GET of a live row and a
    // subsequent authoritative deleted:true receipt if the final GET failed.
    stored.entries[key]={...proposal,note:'',label:'Stale Windows row',version:1};
    stored.blocked[key]={remote:stored.entries[key],version:2,deleted:true,reason:'Another device changed this record.'};
    stored.lastImport.items[key].state='conflicts';
    const n=h.create();await n.init();const state=n.snapshot();
    assert.deepEqual(state.entries,[]);assert.equal(state.tombstones[proposal.id],2);
    assert.equal(state.conflicts[0].exactIdRemoved,true);assert.equal(state.conflicts[0].local.label,proposal.label);
    assert.equal(state.conflicts[0].remote,null);assert.deepEqual(makeBackup(state).entries,[]);
    if(choice==='skip') await n.resolveConflict(key,'remote',2);
    else await n.undoLastImport(state.lastImport.id);
    const reopened=h.create();await reopened.init();
    assert.deepEqual(reopened.snapshot().entries,[]);assert.equal(reopened.snapshot().tombstones[proposal.id],2);
    assert.equal(reopened.snapshot().pending,0);assert.equal(reopened.snapshot().lastImport.skipped,1);
  }
});

test('live-ID conflicts hide an unknown amount until Windows supplies it, then show only its latest confirmed value through edits and removal',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const submitted=sample({id:'imp-collision',label:'Rejected local amount',amountCents:10000});
  await c.importEntries([submitted],{name:'Collision.csv'});
  let failState=false;
  c.send=(method,path,...args)=>failState && path==='/api/state'?Promise.reject(new RequestError(0,{error:'unreachable'})):h.send(method,path,...args);
  h.controls.beforeWrite=async()=>{
    await createManual(h,submitted.id,{amountCents:450,label:'Windows transaction'});failState=true;
  };
  await c.sync();let state=c.snapshot();
  assert.equal(state.conflicts[0].importRejected,true);assert.equal(state.conflicts[0].exactIdRemoved,false);
  assert.equal(state.conflicts[0].awaitingRemote,true);assert.deepEqual(state.entries,[]);assert.deepEqual(state.tombstones,{});
  assert.deepEqual(makeBackup(state).entries,[]);assert.equal(transactionCSV(state).includes('100.00'),false);
  const n=h.create();await n.init();assert.deepEqual(n.snapshot().entries,[]);await n.sync();state=n.snapshot();
  assert.equal(state.conflicts[0].awaitingRemote,false);assert.equal(state.conflicts[0].local.amountCents,10000);
  assert.equal(state.conflicts[0].remote.amountCents,450);assert.equal(state.entries[0].amountCents,450);
  assert.equal(makeBackup(state).entries[0].amountCents,450);assert.equal(transactionCSV(state).includes('4.50'),true);
  await h.send('PUT','/api/entries/'+submitted.id,{entry:{...submitted,label:'Edited on Windows',amountCents:395},baseVersion:1});
  await n.sync();assert.equal(n.snapshot().entries[0].amountCents,395);
  await h.send('DELETE','/api/entries/'+submitted.id,{baseVersion:2});await n.sync();
  assert.equal(n.snapshot().conflicts[0].exactIdRemoved,true);assert.deepEqual(n.snapshot().entries,[]);
  await assert.rejects(n.resolveConflict(state.conflicts[0].id,'remote',1),/changed/);
  await n.resolveConflict(state.conflicts[0].id,'remote',3);assert.equal(n.snapshot().tombstones[submitted.id],3);
});

test('a stable-ID tombstone supersedes an older separate-purchase offer and rejects its stale decision',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const source=await createManual(h,'removed-separate');const candidate={...source,id:'imp-now-exact'};
  await c.importEntries([candidate],{name:'Old.csv'});
  await h.send('DELETE','/api/entries/'+source.id,{baseVersion:1});await c.sync();
  const old=c.snapshot().conflicts[0];assert.equal(old.removalHold,true);
  await h.send('PUT','/api/entries/'+candidate.id,{entry:candidate,baseVersion:0,removalReview:old.removalReview});
  await h.send('DELETE','/api/entries/'+candidate.id,{baseVersion:1});await c.sync();
  const current=c.snapshot().conflicts[0];
  assert.equal(current.exactIdRemoved,true);assert.equal(current.removalHold,false);assert.deepEqual(c.snapshot().entries,[]);
  await assert.rejects(c.resolveConflict(old.id,'local',old.version,old.removalReview),/changed/);
  await assert.rejects(c.resolveConflict(old.id,'remote',current.version,old.removalReview),/changed/);
  await c.resolveConflict(current.id,'remote',current.version);await c.sync();assert.equal(h.hosts[h.a].entries.size,0);
});

test('permanent validation refusals hold imported rows without inventing a tombstone or a recoverable purchase',async()=>{
  const h=harness(),c=h.create();await c.init();await c.pair({fingerprint:h.a});
  const input=sample({id:'imp-invalid-on-host'});
  await c.importEntries([input],{name:'Rejected.csv'});
  c.send=(method,path,...args)=>method==='PUT' && path.endsWith(input.id)?
    Promise.reject(new RequestError(422,{error:'Unsupported category on this host.'})):h.send(method,path,...args);
  await c.sync();const state=c.snapshot(),conflict=state.conflicts[0];
  assert.equal(conflict.importRejected,true);assert.equal(conflict.exactIdRemoved,false);assert.equal(conflict.removalHold,false);
  assert.deepEqual(state.entries,[]);assert.deepEqual(state.tombstones,{});assert.deepEqual(makeBackup(state).entries,[]);
  await assert.rejects(c.resolveConflict(conflict.id,'local',0),/rejected/);await c.resolveConflict(conflict.id,'remote',0);
  assert.equal(c.snapshot().pending,0);assert.equal(c.snapshot().lastImport.skipped,1);
});

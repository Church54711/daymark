import test from 'node:test';
import assert from 'node:assert/strict';
import { LedgerClient, RequestError } from '../web/client.js';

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
}
const sample = overrides => ({
  kind: 'expense', label: 'Milk tea', category: 'Food & drinks', date: '2026-11-23', amountCents: 625, ...overrides,
});
function fakeHost(hostId) {
  return { hostId, entries: new Map(), tombstones: new Map(), plan: new LedgerClient().snapshot().plan, planVersion: 0 };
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
    });
    if (path === '/api/import') {
      (controls.batchSizes ||= []).push(body.entries.length);
      if (controls.legacy) throw new RequestError(403,{error:'Desktop-only operation'});
      assert.ok(new TextEncoder().encode(JSON.stringify(body)).length <= 65536);
      const receipts = [];
      for (const entry of body.entries) {
        try {
          const reply = await send('PUT','/api/entries/'+entry.id,{entry,baseVersion:0});
          receipts.push({id:entry.id,status:200,version:reply.version});
        } catch (error) {
          if (error.status !== 409) throw error;
          receipts.push({id:entry.id,status:409,...error.data});
        }
      }
      if (controls.dropBatch) { controls.dropBatch=false; throw new RequestError(0,{error:'reply lost'}); }
      return {receipts};
    }
    if (path === '/api/plan') {
      if (body.baseVersion !== h.planVersion) throw new RequestError(409, { error: 'newer plan', version: h.planVersion });
      h.plan = structuredClone(body.plan); return { version: ++h.planVersion };
    }
    assert.match(path, /^\/api\/entries\//);
    const id = path.split('/').pop(), entry = h.entries.get(id);
    const tombstone = h.tombstones.get(id);
    let version = entry?.version || tombstone || 0;
    if (version === body.baseVersion + 1 &&
        (method === 'PUT' ? entry && JSON.stringify({ ...body.entry, version }) === JSON.stringify(entry) : tombstone))
      return { version };
    if (tombstone || version !== body.baseVersion) throw new RequestError(409, { error: 'newer entry', version, deleted: !!tombstone });
    version++;
    if (method === 'PUT') h.entries.set(id, { ...body.entry, version });
    else { h.entries.delete(id); h.tombstones.set(id, version); }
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
  assert.equal(c.snapshot().status,'offline'); assert.equal(h.hosts[h.a].entries.size,8);
  const next=h.create(); await next.init(); await next.sync();
  assert.equal(h.hosts[h.a].entries.size,20); assert.equal(next.snapshot().pending,0);
  assert.deepEqual(h.controls.batchSizes,[8,8,8,4]);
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
  await c.importEntries([a,b,sample({id:'new-row'})]);await c.sync();
  const state=c.snapshot();
  assert.equal(state.pending,2);assert.equal(state.conflicts.length,2);assert.equal(state.status,'conflict');
  assert.equal(h.hosts[h.a].entries.get('new-row').version,1);assert.ok(!h.hosts[h.a].entries.has(a.id));
});

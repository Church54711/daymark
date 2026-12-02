// The same ledger client runs in the desktop window and the Android WebView.
// Account credentials stay in the desktop session or the Android keystore.
const initialPlan = {
  startingCents: 0, monthlyIncomeCents: 0, monthlyExpenseCents: 0,
  cutCents: 0, cutFrequency: 'week', retirementCents: 0, contributionCents: 0,
  matchCents: 0, annualRate: 5, years: 20, accountType: '401k', savingsStartDate: '', monthlyLimits:{}, recurringEntries:[],
};
const maximumCents = 100_000_000_000_000;
const unbound = 'android:first-device-ledger';
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const clone = value => JSON.parse(JSON.stringify(value));
const entryKey = id => 'entry:' + id;
const newLedger = () => ({
  entries: {}, plan: { ...initialPlan }, planVersion: 0, hostId: null,
  queue: [], blocked: {}, lastSync: null,
});

class LedgerStore {
  async open() {
    if (!this.connection) {
      this.connection = new Promise((resolve, reject) => {
        const req = indexedDB.open('daymark-ledgers', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('workspaces');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
      });
    }
    return this.connection;
  }

  // Read and edit the latest records in a single transaction, including when
  // another window saved while this one was in the background.
  async change(keys, edit) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('workspaces', 'readwrite');
      const store = tx.objectStore('workspaces');
      const values = Object.create(null);
      let remaining = keys.length, result, failure;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure || tx.error || new Error('Device storage is unavailable.'));
      for (const key of keys) {
        const read = store.get(key);
        read.onsuccess = () => {
          values[key] = read.result;
          if (--remaining) return;
          try {
            result = edit(values);
            for (const changed of Object.keys(result.writes || {})) {
              const value = result.writes[changed];
              if (value == null) store.delete(changed);
              else store.put(value, changed);
            }
            result = result.value;
          } catch (error) {
            failure = error;
            tx.abort();
          }
        };
      }
    });
  }
  read(key) { return this.change([key], values => ({ value: values[key] })); }
}

export class RequestError extends Error {
  constructor(status, data) {
    super(data?.error || ('Request failed (' + status + ').'));
    this.status = status;
    this.data = data;
  }
}

function transport(win) {
  const native = win?.PocketAndroid;
  const waiting = new Map();
  if (native) {
    win.pocketNativeResult = (id, status, json) => {
      const reply = waiting.get(String(id));
      if (!reply) return;
      waiting.delete(String(id));
      clearTimeout(reply.timer);
      try {
        const data = json ? JSON.parse(json) : {};
        if (Number(status) < 200 || Number(status) >= 300) throw new RequestError(Number(status), data);
        reply.resolve(data);
      } catch (error) { reply.reject(error); }
    };
  }
  return async (method, path, body, token) => {
    if (!/^\/(api|native)\/[a-zA-Z0-9_/-]+$/.test(path)) throw new Error('Invalid request path.');
    if (native) {
      return new Promise((resolve, reject) => {
        const id = win.crypto.randomUUID();
        const timer = path === '/native/export' ? null : setTimeout(() => {
          waiting.delete(id);
          reject(new RequestError(0, { error: 'The Windows app did not respond.' }));
        }, path === '/api/state' ? 55_000 : 25_000);
        waiting.set(id, { resolve, reject, timer });
        try { native.request(id, method, path, body === undefined ? '' : JSON.stringify(body)); }
        catch (error) { clearTimeout(timer); waiting.delete(id); reject(error); }
      });
    }
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await win.fetch(path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(path === '/api/ai/ask' || path === '/api/plaid/transactions' ? 120_000 : 25_000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new RequestError(response.status, data);
    return data;
  };
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < '0001-01-01') return false;
  const iso = new Date(date + 'T12:00:00Z');
  return Number.isFinite(iso.getTime()) && iso.toISOString().slice(0, 10) === date;
}
function validateEntry(input, id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Invalid transaction ID.');
  if (!['income', 'expense'].includes(input.kind)) throw new Error('Choose income or expense.');
  const label = String(input.label || '').trim(), category = String(input.category || '').trim();
  const note = String(input.note || '');
  if (!label || Array.from(label).length > 180) throw new Error('Enter a name of up to 180 characters.');
  if (!category || Array.from(category).length > 80) throw new Error('Choose a category of up to 80 characters.');
  if (Array.from(note).length > 2000) throw new Error('Keep the note under 2,001 characters.');
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 1 || input.amountCents > maximumCents)
    throw new Error('Enter a positive amount within the supported range.');
  if (!validDate(input.date)) throw new Error('Choose a valid date.');
  return { id, kind: input.kind, label, category, amountCents: input.amountCents, date: input.date, note };
}
function validatePlan(input) {
  const plan = { ...initialPlan, ...input };
  for (const key of Object.keys(initialPlan).filter(k => k.endsWith('Cents'))) {
    if (!Number.isSafeInteger(plan[key]) || plan[key] > maximumCents ||
        plan[key] < (key === 'startingCents' ? -maximumCents : 0)) throw new Error('Enter valid amounts for the plan.');
  }
  if (!['week', 'month'].includes(plan.cutFrequency) || !['401k', 'roth'].includes(plan.accountType))
    throw new Error('Choose a supported plan type and frequency.');
  if (!Number.isFinite(plan.annualRate) || plan.annualRate < -99 || plan.annualRate > 100 ||
      !Number.isInteger(plan.years) || plan.years < 1 || plan.years > 100)
    throw new Error('Check the growth rate and projection years.');
  if (plan.savingsStartDate && !validDate(plan.savingsStartDate)) throw new Error('Choose a valid savings start date.');
  const limits = plan.monthlyLimits;
  if (!limits || typeof limits!=='object' || Array.isArray(limits) || Object.keys(limits).length>200 ||
    Object.entries(limits).some(([k,v])=>!k || k!==k.trim() || [...k].length>80 || ['income','constructor','prototype','__proto__'].includes(k) ||
      !Number.isSafeInteger(v) || v<1 || v>maximumCents)) throw new Error('Choose valid categories and positive monthly targets.');
  const rules = plan.recurringEntries;
  if (!Array.isArray(rules) || rules.length>100 || new Set(rules.map(r=>r?.id)).size!==rules.length)
    throw new Error('Choose up to 100 distinct recurring entries.');
  for (const r of rules) {
    if (!r || typeof r.id!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.id) || !Number.isInteger(r.day) || r.day<1 || r.day>31 ||
      typeof r.startMonth!=='string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(r.startMonth) ||
      typeof r.label!=='string' || !r.label.trim() || [...r.label].length>180 ||
      typeof r.category!=='string' || !r.category.trim() || [...r.category].length>80 ||
      !['income','expense'].includes(r.kind) || !Number.isSafeInteger(r.amountCents) || r.amountCents<1 || r.amountCents>maximumCents)
      throw new Error('Check the details of each recurring entry.');
  }
  return plan;
}

function projected(ledger) {
  const entries = { ...ledger.entries };
  const tombstones = {...ledger.tombstones};
  let plan = { ...initialPlan, ...ledger.plan }, planVersion = ledger.planVersion;
  for (const op of ledger.queue) {
    if (op.key === 'plan') { plan = {...plan,...op.value}; planVersion = op.baseVersion + 1; }
    else if (op.value === null) {delete entries[op.key]; tombstones[op.key]=op.baseVersion+1;}
    else {entries[op.key] = { ...op.value, version: op.baseVersion + 1 }; delete tombstones[op.key];}
  }
  return { entries, plan, planVersion, tombstones };
}
function commitValue(ledger, op, version) {
  if (op.key === 'plan') { ledger.plan = op.value; ledger.planVersion = version; }
  else {
    ledger.tombstones ||= {}; ledger.undoTombstones ||= {};
    delete ledger.undoTombstones[op.key];
    if (op.value === null) {
      delete ledger.entries[op.key]; ledger.tombstones[op.key]=version;
      if (op.undoOf) ledger.undoTombstones[op.key]={version,mutationId:op.opId};
    } else { ledger.entries[op.key] = { ...op.value, version }; delete ledger.tombstones[op.key]; }
  }
}

function importSummary(ledger, entries) {
  const record=ledger.lastImport;
  if (!record) return null;
  const summary={id:record.id,name:record.name,createdAt:record.createdAt,count:0,queued:0,saved:0,conflicts:0,
    undoQueued:0,undone:0,skipped:0,eligible:0,undoRequested:!!record.undoRequested};
  for (const [key,item] of Object.entries(record.items)) {
    summary.count++; summary[item.state]++;
    if (['queued','saved'].includes(item.state) && entries[key]?.version===item.version && !ledger.blocked[key]) summary.eligible++;
  }
  return summary;
}

// The server limits every write to 64 KiB. Measure UTF-8 bytes so imported
// notes in any language fit. A repeated key or a versioned edit is a barrier.
function* writeGroups(queue) {
  const encoder = new TextEncoder();
  let group = [], keys = new Set(), bytes = 40;
  for (const op of queue) {
    const create = op.key !== 'plan' && op.baseVersion === 0 && op.value !== null;
    const size = create ? encoder.encode(JSON.stringify(op.value)).length + (op.tracked ? op.opId.length : 0) + 4 : 0;
    if (group.length && (!create || group.length >= 32 || keys.has(op.key) || bytes + size > 65536)) {
      yield group;
      group = []; keys = new Set(); bytes = 40;
    }
    if (create) { group.push(op); keys.add(op.key); bytes += size; }
    else yield [op];
  }
  if (group.length) yield group;
}

export class LedgerClient {
  constructor({ win = globalThis.window, store = new LedgerStore(), send, platform, uuid } = {}) {
    this.win = win;
    this.store = store;
    this.send = send || transport(win);
    this.platform = platform || (win?.PocketAndroid ? 'android' : 'windows');
    this.uuid = uuid || (() => crypto.randomUUID());
    this.listeners = new Set();
    this.ledger = newLedger();
    this.status = 'loading';
    this.error = '';
    this.paired = false;
    this.transit = Promise.resolve();
  }
  snapshot() {
    const { entries, plan, planVersion, tombstones } = projected(this.ledger);
    const conflicts = Object.entries(this.ledger.blocked).map(([id, info]) => {
      const local = id === 'plan' ? plan : entries[id] || null;
      return { id, kind: id === 'plan' ? 'plan' : 'entry', local, ...info,
        label: local?.label || info.remote?.label || (id === 'plan' ? 'Savings plan' : 'Deleted transaction') };
    });
    return clone({
      entries: Object.values(entries).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)),
      plan, planVersion, status: this.status, pending: this.ledger.queue.length,
      workspaceId:this.scope || null,lastImport:importSummary(this.ledger,entries),
      tombstones:Object.fromEntries(Object.entries(tombstones).map(([key,version])=>[key.slice(6),version])),
      platform: this.platform, paired: this.paired, conflicts, lastSync: this.ledger.lastSync, error: this.error,
    });
  }
  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }
  emit() {
    if (this.listeners.size) {
      const state = this.snapshot();
      for (const fn of this.listeners) fn(state);
    }
  }
  async init() {
    if (!this.initializing) this.initializing = this.start().catch(error => {
      this.status = 'error'; this.error = error.message; this.emit();
      throw error;
    });
    await this.initializing;
    return this.snapshot();
  }
  async start() {
    const meta = await this.store.read(this.metaKey());
    if (this.platform === 'android') {
      const status = await this.request('GET', '/native/status');
      this.paired = status.paired === true;
      await this.activate(this.paired ? this.mobileScope(status.fingerprint) : meta?.scope || unbound);
    } else {
      let previous = null;
      try { previous = JSON.parse(this.win.sessionStorage.getItem('daymark.session')); } catch {}
      const params = new URLSearchParams(this.win.location.hash.slice(1));
      const ticket = params.get('ticket');
      let exchangeError;
      if (ticket) {
        try {
          previous = await this.request('POST', '/api/session', { ticket });
          if (!previous.hostId || !previous.token) throw new Error('Invalid Windows session.');
          try { this.win.sessionStorage.setItem('daymark.session', JSON.stringify(previous)); } catch {}
        } catch (error) { exchangeError = error; }
        params.delete('ticket');
        const fragment = params.size ? '#' + params : '';
        this.win.history.replaceState(null, '', this.win.location.pathname + this.win.location.search + fragment);
      }
      this.token = previous?.token;
      this.authorizedHost = previous?.hostId;
      const scope = previous?.hostId ? 'windows:' + previous.hostId : meta?.scope;
      if (scope) await this.activate(scope);
      this.paired = !!this.token;
      if (exchangeError && !this.paired) this.error = 'Open Daymark from the Windows app to unlock this session.';
    }
    this.status = this.paired ? 'syncing' : this.platform === 'android' ? 'local' : 'locked';
    if (this.status === 'locked' && !this.error) this.error = 'Open Daymark from the Windows app to unlock this session.';
    if (this.win?.BroadcastChannel) {
      this.channel = new this.win.BroadcastChannel('daymark-changes-v1');
      this.channel.onmessage = event => {
        if (event.data === this.scope) this.refreshCache().catch(() => {});
      };
    }
    if (this.win?.addEventListener) {
      this.onWake = () => this.schedule();
      this.onVisible = () => { if (!this.win.document.hidden) this.schedule(); };
      this.win.addEventListener('online', this.onWake);
      this.win.addEventListener('focus', this.onWake);
      this.win.document.addEventListener('visibilitychange', this.onVisible);
      this.interval = this.win.setInterval(() => { if (!this.win.document.hidden) this.schedule(); }, 30_000);
    }
    this.emit();
    if (this.paired) this.schedule();
  }
  metaKey() { return 'active:' + this.platform; }
  mobileScope(fingerprint) {
    const hex = String(fingerprint || '').replace(/:/g, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('The paired computer did not provide a valid identity.');
    return 'android:' + hex;
  }
  async activate(scope) {
    const metaKey = this.metaKey();
    const keys = [...new Set([scope, metaKey, ...(this.platform === 'android' ? [unbound] : [])])];
    const ledger = await this.store.change(keys, values => {
      const ledger = values[scope] || newLedger();
      const writes = { [scope]: ledger, [metaKey]: { scope } };
      // Only never-paired records travel to the first computer. Records made
      // after unpairing belong to the old computer's retained workspace.
      if (this.platform === 'android' && scope !== unbound && (!values[metaKey] || values[metaKey].scope === unbound) && values[unbound]) {
        ledger.queue.push(...values[unbound].queue);
        if (values[unbound].lastImport) ledger.lastImport=values[unbound].lastImport;
        writes[unbound] = null;
      }
      return { writes, value: ledger };
    });
    this.scope = scope;
    this.ledger = ledger;
  }
  async refreshCache() {
    const scope = this.scope;
    const ledger = scope && await this.store.read(scope);
    if (scope === this.scope && ledger) { this.ledger = ledger; this.emit(); }
  }
  async edit(fn, scope = this.scope) {
    if (!scope) throw new Error('Open Daymark from the Windows app first.');
    const ledger = await this.store.change([scope], values => {
      const current = values[scope] || newLedger();
      fn(current);
      return { writes: { [scope]: current }, value: current };
    });
    if (scope === this.scope) { this.ledger = ledger; this.emit(); }
    this.channel?.postMessage(scope);
  }
  async addChange(key, value, expected) {
    let version;
    await this.edit(ledger => {
      if (own(ledger.blocked, key)) throw new Error('Resolve the existing sync conflict first.');
      const current = projected(ledger);
      const baseVersion = key === 'plan' ? current.planVersion : current.entries[key]?.version || 0;
      if (expected !== undefined && expected !== baseVersion) throw new Error('This item changed. Reopen it to edit the latest version.');
      if (value === null && !baseVersion) throw new Error('This transaction was already removed.');
      if (key==='plan') value=validatePlan({...current.plan,...value});
      ledger.queue.push({ opId: this.uuid(), key, value, baseVersion });
      version = baseVersion + 1;
    });
    this.schedule();
    return version;
  }
  async saveEntry(input) {
    const entry = validateEntry(input, input.id || this.uuid());
    const version = await this.addChange(entryKey(entry.id), entry, input.version ?? 0);
    return { ...entry, version };
  }
  // Statement imports are one durable local action, including the final check
  // for rows just added by another window. Existing row IDs retain their edits.
  async importEntries(inputs, {name} = {}) {
    const totals=await this.queueImported(inputs,{name,backup:false});
    return totals.added+totals.restored;
  }
  async restoreEntries(inputs) { return this.queueImported(inputs,{backup:true}); }
  async queueImported(inputs,{name,backup}) {
    const entries=inputs.map(input=>validateEntry(input,input.id));
    const result={added:0,restored:0,skipped:0};
    await this.edit(ledger=>{
      const current=projected(ledger), seen=new Set(Object.keys(current.entries));
      const latest=new Map(ledger.queue.map(op=>[op.key,op]));
      const manifest=name ? {id:this.uuid(),name:String(name).slice(0,255),createdAt:new Date().toISOString(),items:{}} : null;
      for (const entry of entries) {
        const key=entryKey(entry.id), version=current.tombstones[key]||0;
        const previous=latest.get(key);
        const undo=previous?.undoOf ? {version:previous.baseVersion+1,mutationId:previous.opId} : ledger.undoTombstones?.[key];
        // Ordinary statement reimports may revive only the exact deletion
        // caused by undo. A backup explicitly restores any observed tombstone.
        if (seen.has(key) || ledger.blocked[key] || (version && !backup && undo?.version!==version)) {result.skipped++;continue;}
        const op={opId:this.uuid(),key,value:entry,baseVersion:version};
        if (backup) op.backup=true;
        if (version) {op.restore=true;if(!backup) op.restoreOf=undo.mutationId;}
        if (manifest) {op.tracked=true;manifest.items[key]={mutationId:op.opId,version:version+1,state:'queued'};}
        seen.add(key);ledger.queue.push(op);
        result[version?'restored':'added']++;
      }
      if (manifest && result.added+result.restored) ledger.lastImport=manifest;
    });
    if (result.added+result.restored) this.schedule();
    return result;
  }
  async undoLastImport(id) {
    const result={removed:0,skipped:0};
    await this.edit(ledger=>{
      const record=ledger.lastImport;
      if (!record || record.id!==id) throw new Error('The most recent statement changed. Reopen it to review.');
      if (record.undoRequested) return;
      const current=projected(ledger);
      for (const [key,item] of Object.entries(record.items)) {
        if (!['queued','saved'].includes(item.state) || ledger.blocked[key] || current.entries[key]?.version!==item.version) {
          if (item.state==='conflicts') {
            const related=ledger.queue.filter(op=>op.key===key);
            // Discard only an isolated unsynced import. Keep any edits made
            // after the import available for conflict review.
            if (related.length===1 && related[0].opId===item.mutationId) {
              ledger.queue=ledger.queue.filter(op=>op.opId!==item.mutationId); delete ledger.blocked[key];
            }
          }
          item.state='skipped';result.skipped++;continue;
        }
        ledger.queue.push({opId:this.uuid(),key,value:null,baseVersion:item.version,undoOf:item.mutationId});
        item.state='undoQueued';result.removed++;
      }
      record.undoRequested=true;
    });
    this.schedule(); return result;
  }
  async deleteEntry(id, version) { await this.addChange(entryKey(id), null, version); }
  async savePlan(plan, version) { return this.addChange('plan', plan, version); }
  request(method, path, body) { return this.send(method, path, body, this.token); }
  serialized(fn) {
    const work = this.transit.then(fn);
    this.transit = work.catch(() => {});
    return work;
  }
  schedule() {
    if (!this.paired || this.scheduled) return;
    this.scheduled = setTimeout(() => { this.scheduled = null; this.sync().catch(() => {}); }, 75);
  }
  async pair(details) {
    if (this.platform !== 'android') throw new Error('Pair from the Android app.');
    await this.serialized(async () => {
      const result = await this.request('POST', '/native/pair', details);
      const scope = this.mobileScope(result.fingerprint);
      await this.activate(scope);
      this.paired = true; this.status = 'syncing'; this.error = ''; this.emit();
    });
    await this.sync();
    return this.snapshot();
  }
  async unpair() {
    if (this.platform !== 'android') throw new Error('Unpair from the Android app.');
    await this.serialized(async () => {
      await this.request('POST', '/native/unpair', {});
      this.paired = false; this.status = 'local'; this.error = ''; this.emit();
    });
  }
  sync() {
    if (this.activeSync) { this.rerun = true; return this.activeSync; }
    this.activeSync = this.serialized(async () => {
      if (!this.paired || !this.scope) return this.snapshot();
      const run = () => this.exchange(this.scope);
      const locks = this.win?.navigator?.locks;
      if (locks) await locks.request('daymark-sync:' + this.scope, run);
      else await run();
      return this.snapshot();
    }).finally(() => {
      this.activeSync = null;
      if (this.rerun) { this.rerun = false; this.schedule(); }
    });
    return this.activeSync;
  }
  async pull(scope) {
    const server = await this.request('GET', '/api/state');
    if (!server.hostId || !Array.isArray(server.entries) || !Number.isInteger(server.planVersion) || !server.plan)
      throw new Error('Windows returned an incomplete ledger.');
    await this.edit(ledger => {
      if ((this.authorizedHost && this.authorizedHost !== server.hostId) || (ledger.hostId && ledger.hostId !== server.hostId))
        throw new Error('The Windows ledger identity changed. Reopen Daymark or pair the correct computer.');
      ledger.hostId = server.hostId;
      ledger.entries = Object.fromEntries(server.entries.map(entry => [entryKey(entry.id), entry]));
      ledger.supportsRecovery = server.supportsRecovery===true;
      if (server.tombstones) ledger.tombstones=Object.fromEntries(Object.entries(server.tombstones).map(([id,version])=>[entryKey(id),version]));
      if (server.undoTombstones) ledger.undoTombstones=Object.fromEntries(Object.entries(server.undoTombstones).map(([id,info])=>[entryKey(id),info]));
      ledger.plan = { ...initialPlan, ...server.plan, monthlyLimits:server.plan.monthlyLimits||{}, recurringEntries:server.plan.recurringEntries||[] };
      ledger.planVersion = server.planVersion;
      for (const [key, conflict] of Object.entries(ledger.blocked)) {
        const remote = key === 'plan' ? ledger.plan : ledger.entries[key] || null;
        conflict.remote = remote;
        if (remote) conflict.version = key === 'plan' ? ledger.planVersion : remote.version;
        else if (ledger.tombstones?.[key]) {conflict.version=ledger.tombstones[key];conflict.deleted=true;}
      }
      ledger.lastSync = new Date().toISOString();
    }, scope);
  }
  async sendOne(op) {
    const plan = op.key === 'plan';
    const path = plan ? '/api/plan' : (op.restore ? '/api/restore/' : '/api/entries/') + op.key.slice('entry:'.length);
    const body = {baseVersion:op.baseVersion};
    if (op.value !== null) body[plan ? 'plan' : 'entry'] = op.value;
    if (op.undoOf && !this.ledger.supportsRecovery) throw new Error('Update Daymark on Windows to safely undo this statement import.');
    if (this.ledger.supportsRecovery && (op.tracked || op.undoOf || op.restore)) {
      body.mutationId=op.opId;
      if (op.undoOf) body.undoOf=op.undoOf;
      if (op.restoreOf) body.restoreOf=op.restoreOf;
    }
    if (plan && !this.ledger.supportsRecovery) {
      body.plan={...op.value};
      if (!Object.keys(body.plan.monthlyLimits||{}).length) delete body.plan.monthlyLimits;
      if (!body.plan.recurringEntries?.length) delete body.plan.recurringEntries;
    }
    try {
      const result = await this.request(op.value === null ? 'DELETE' : 'PUT', path, body);
      if (!Number.isSafeInteger(result.version) || result.version < 1) throw new Error('Windows did not confirm the saved version.');
      return {op, version:result.version, existing:result.existing===true};
    } catch (error) {
      if (![400, 404, 409, 422].includes(error.status)) throw error;
      return {op, error:error.message, version:error.data?.version, deleted:error.data?.deleted, status:error.status};
    }
  }
  async checkpoint(receipts, scope) {
    const confirmed = new Map(receipts.map(r => [r.op.opId, r]));
    await this.edit(ledger => {
      const cancelUndos=new Set(), queuedUndos=new Set(ledger.queue.filter(op=>op.undoOf).map(op=>op.undoOf));
      ledger.queue = ledger.queue.filter(op => {
        if (op.undoOf && cancelUndos.has(op.undoOf)) return false;
        const receipt = confirmed.get(op.opId);
        if (!receipt) return true;
        const item=ledger.lastImport?.items[op.key];
        const isSource=item?.mutationId===op.opId;
        const isUndo=op.undoOf && item?.mutationId===op.undoOf;
        if (!receipt.error) {
          commitValue(ledger, op, receipt.version);
          if (isSource && item.state!=='skipped') {
            if (receipt.existing || !ledger.supportsRecovery) item.state='skipped';
            else if (item.state!=='undoQueued') item.state='saved';
          }
          if (op.tracked && (receipt.existing || !ledger.supportsRecovery)) cancelUndos.add(op.opId);
          if (isUndo) item.state='undone';
          return false;
        }
        if (op.undoOf && [404,409].includes(receipt.status)) {
          if (isUndo) item.state='skipped';
          return false; // The expected import no longer owns this version.
        }
        if (op.tracked && queuedUndos.has(op.opId)) {
          if (isSource) item.state='skipped';
          cancelUndos.add(op.opId);
          return false; // The local import was undone before it reached Windows.
        }
        if (isSource) item.state='conflicts';
        const plan = op.key === 'plan';
        const remote = plan ? ledger.plan : ledger.entries[op.key] || null;
        ledger.blocked[op.key] = {
          remote, version:receipt.version ?? (plan ? ledger.planVersion : remote?.version || 0),
          deleted:receipt.deleted === true || (!remote && !plan), reason:receipt.error,
        };
        return true;
      });
    }, scope);
  }
  async sendCreates(ops) {
    const body={entries:ops.map(op => op.value)};
    if (this.ledger.supportsRecovery && ops.some(op=>op.tracked)) body.mutationIds=ops.map(op=>op.tracked?op.opId:'');
    const reply = await this.request('POST','/api/import',body);
    if (!Array.isArray(reply.receipts) || reply.receipts.length !== ops.length) throw new Error('Windows did not confirm the import.');
    return reply.receipts.map((receipt, i) => {
      if (receipt?.id !== ops[i].value.id || !Number.isSafeInteger(receipt.version) ||
        !(receipt.status === 200 && receipt.version === 1 || [400,409].includes(receipt.status) && receipt.version >= 0 && receipt.error)) {
        throw new Error('Windows returned an incomplete import confirmation.');
      }
      return {op:ops[i], version:receipt.version, error:receipt.error, deleted:receipt.deleted, existing:receipt.existing===true, status:receipt.status};
    });
  }
  async exchange(scope) {
    this.status = 'syncing'; this.error = ''; this.emit();
    try {
      // Verify the peer and its ledger identity before sending a single edit.
      await this.pull(scope);
      const batch = this.ledger.queue.slice();
      let supportsImport = true;
      for (const group of writeGroups(batch)) {
        const current = this.ledger;
        const pending = new Set(current.queue.map(item => item.opId));
        const ops = group.filter(op => !own(current.blocked,op.key) && pending.has(op.opId));
        if (supportsImport && ops.length > 1) {
          let receipts;
          try { receipts = await this.sendCreates(ops); }
          catch (error) {
            // Earlier Windows hosts have no batch endpoint. Their paired-device
            // router returns 403 for unknown routes; desktop returns 404.
            if (![403,404,405].includes(error.status)) throw error;
            supportsImport = false;
          }
          if (receipts) { await this.checkpoint(receipts,scope); continue; }
        }
        for (const op of ops) await this.checkpoint([await this.sendOne(op)],scope);
      }
      if (batch.length) await this.pull(scope);
      this.status = Object.keys(this.ledger.blocked).length ? 'conflict' : 'synced';
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        this.status = 'locked';
        this.error = this.platform === 'android' ? 'Pair again to reconnect this device.' : 'Reopen the Windows app to restore access.';
      } else if (error.status === 0 || error instanceof TypeError || ['TimeoutError', 'AbortError'].includes(error.name)) {
        this.status = 'offline'; this.error = 'Windows is unreachable. Your changes are saved on this device.';
      } else { this.status = 'error'; this.error = error.message; }
    }
    this.emit();
  }
  async resolveConflict(key, choice, reviewedVersion) {
    if (!['local', 'remote'].includes(choice)) throw new Error('Choose which version to keep.');
    await this.edit(ledger => {
      const conflict = ledger.blocked[key];
      if (!conflict) return;
      if (reviewedVersion !== undefined && reviewedVersion !== conflict.version)
        throw new Error('Another device changed this item again. Reopen the conflict to review the latest version.');
      const last = ledger.queue.filter(op => op.key === key).at(-1);
      const item=ledger.lastImport?.items[key];
      if (item?.state==='conflicts') item.state='skipped';
      ledger.queue = ledger.queue.filter(op => op.key !== key);
      delete ledger.blocked[key];
      if (choice !== 'local' || !last || (last.value === null && !conflict.remote)) return;
      let value = last.value, newKey = key, baseVersion = conflict.version;
      // Deleted IDs are tombstoned on the host. A restored transaction needs
      // a new ID so an old offline edit can never resurrect the deleted row.
      if (key !== 'plan' && value && !conflict.remote && conflict.deleted) {
        if ((last.restore || last.backup) && ledger.supportsRecovery) {
          ledger.queue.push({opId:this.uuid(),key,value,baseVersion,restore:true});return;
        }
        value = { ...value, id: this.uuid() }; newKey = entryKey(value.id); baseVersion = 0;
      }
      ledger.queue.push({ opId: this.uuid(), key: newKey, value, baseVersion });
    });
    if (!Object.keys(this.ledger.blocked).length && this.status === 'conflict') {
      this.status = this.paired ? 'syncing' : 'local'; this.emit();
    }
    this.schedule();
  }
  close() {
    clearTimeout(this.scheduled);
    if (this.interval) this.win.clearInterval(this.interval);
    this.win?.removeEventListener?.('online', this.onWake);
    this.win?.removeEventListener?.('focus', this.onWake);
    this.win?.document?.removeEventListener?.('visibilitychange', this.onVisible);
    this.channel?.close();
  }
}
export const client = new LedgerClient();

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
const validMatch = value => typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const importedID = id => id.startsWith('imp-') || id.startsWith('plaid-');
async function originalMatch(entry) {
  if (!entry) return undefined;
  if (validMatch(entry.statementMatch)) return entry.statementMatch;
  const {statementMatch}=await import('./statement-parser.js');
  return statementMatch(entry);
}
function publicEntry(entry, modernHost) {
  if (modernHost || !entry?.statementMatch) return entry;
  const {statementMatch: ignored,...legacy}=entry;
  return legacy;
}
function guardedImport(op) {
  return op?.value && op.key!=='plan' && (op.restoreOf || op.baseVersion===0) &&
    (op.tracked || op.value.statementMatch || importedID(op.value.id));
}
async function reviewTokens(matches,versions) {
  if (!Object.keys(matches).length) return new Map();
  const {deletionApprovalTokens}=await import('./statement-parser.js');
  return deletionApprovalTokens(matches,versions);
}
function bareKeys(map) {
  return Object.fromEntries(Object.entries(map||{}).map(([key,value])=>[key.slice(6),value]));
}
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
  async keys() {
    const db=await this.open();
    return new Promise((resolve,reject)=>{
      const request=db.transaction('workspaces').objectStore('workspaces').getAllKeys();
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
  }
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
      // The host sets the installer download deadline and waits for Windows to open setup.
      signal: path === '/api/updates/install' ? undefined :
        AbortSignal.timeout(path === '/api/ai/ask' || path === '/api/plaid/transactions' ? 120_000 : 25_000),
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
  if (input.statementMatch!==undefined && !validMatch(input.statementMatch)) throw new Error('Invalid statement fingerprint.');
  return { id, kind: input.kind, label, category, amountCents: input.amountCents, date: input.date, note,
    ...(input.statementMatch?{statementMatch:input.statementMatch}:{}) };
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

// A refused statement is a proposal in the outbox. Its 409 can arrive
// after the last successful GET. Use whichever Windows observation is newer.
function importRefusal(ledger,op,info) {
  if (!info.removalHold && (!guardedImport(op) || op.backup)) return null;
  const cached=ledger.entries[op.key],reported=info.remote;
  const entry=(reported?.version||0)>(cached?.version||0)?reported:cached;
  const tombstone=ledger.tombstones?.[op.key]||0;
  const version=Math.max(info.version||0,entry?.version||0,tombstone);
  const deleted=version>0 && (tombstone===version || (info.deleted===true && info.version===version));
  const remote=!deleted && entry?.version===version ? entry : null;
  // An owned undo tombstone at baseVersion can still be restored after a
  // cross-ID review. A later use or deletion of this exact ID rules that out.
  const removalHold=!!info.removalHold && (op.backup || (!remote && version===op.baseVersion));
  const exactIdRemoved=!removalHold && deleted && (!info.status || info.status===409);
  return {remote,version,deleted,removalHold,importRejected:!removalHold,exactIdRemoved,
    awaitingRemote:!remote && !deleted && version>0,opId:op.opId,local:op.value};
}
function importRefusals(ledger) {
  const result=new Map(),seen=new Set();
  if (!Object.keys(ledger.blocked).length) return result;
  for (const op of ledger.queue) {
    if (!ledger.blocked[op.key]) continue;
    if (!seen.has(op.key)) {
      seen.add(op.key);
      const hold=importRefusal(ledger,op,ledger.blocked[op.key]);
      if (hold) result.set(op.key,hold);
    } else if (result.has(op.key) && op.value) result.get(op.key).local=op.value;
  }
  return result;
}
function applyRefusal(entries,tombstones,key,hold) {
  if (hold.remote) entries[key]=hold.remote; else delete entries[key];
  if (hold.deleted) tombstones[key]=hold.version; else delete tombstones[key];
}
function retainRefusal(ledger,key,hold) {
  ledger.tombstones||={};
  if (!hold.deleted || ledger.tombstones[key]!==hold.version) {
    if (ledger.deletedImportMatches) delete ledger.deletedImportMatches[key];
    if (ledger.undoTombstones) delete ledger.undoTombstones[key];
  }
  applyRefusal(ledger.entries,ledger.tombstones,key,hold);
}
function projected(ledger) {
  const entries = { ...ledger.entries };
  const tombstones = {...ledger.tombstones};
  const refused=importRefusals(ledger);
  for (const [key,hold] of refused) applyRefusal(entries,tombstones,key,hold);
  let plan = { ...initialPlan, ...ledger.plan }, planVersion = ledger.planVersion;
  for (const op of ledger.queue) {
    if (refused.has(op.key)) continue;
    if (op.key === 'plan') { plan = {...plan,...op.value}; planVersion = op.baseVersion + 1; }
    else if (op.value === null) {delete entries[op.key]; tombstones[op.key]=op.baseVersion+1;}
    else {
      const original=entries[op.key]?.statementMatch;
      entries[op.key] = { ...(validMatch(original)?{statementMatch:original}:{}), ...op.value, version: op.baseVersion + 1 };
      delete tombstones[op.key];
    }
  }
  return { entries, plan, planVersion, tombstones, refused };
}
function commitValue(ledger, op, version, deletedMatch) {
  if (op.key === 'plan') { ledger.plan = op.value; ledger.planVersion = version; }
  else {
    ledger.tombstones ||= {}; ledger.undoTombstones ||= {};
    ledger.deletedImportMatches ||= {};
    delete ledger.deletedImportMatches[op.key];
    delete ledger.undoTombstones[op.key];
    if (op.value === null) {
      delete ledger.entries[op.key]; ledger.tombstones[op.key]=version;
      if (op.undoOf) ledger.undoTombstones[op.key]={version,mutationId:op.opId};
      else if (validMatch(deletedMatch)) ledger.deletedImportMatches[op.key]=deletedMatch;
    } else {
      const original=ledger.entries[op.key]?.statementMatch;
      ledger.entries[op.key] = { ...(validMatch(original)?{statementMatch:original}:{}), ...op.value, version };
      delete ledger.tombstones[op.key];
    }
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

function restoreSummary(record, projection) {
  if (!record) return null;
  const {items:stored,...details}=record;
  const result={...details,total:0,queued:0,acknowledged:0,alreadyOnWindows:0,conflicts:0,keptWindows:0,retainedOnWindows:0,changed:0,items:[]};
  for (const item of stored) {
    const version=item.kind==='plan'?projection.planVersion:projection.entries[entryKey(item.id)]?.version;
    const confirmed=item.state==='acknowledged' || item.state==='alreadyOnWindows';
    const state=item.state==='keptWindows' && !item.explicitWindowsChoice ? 'retainedOnWindows' :
      confirmed && version!==item.version ? 'changed' : item.state;
    result.total++; result[state]++;
    result.items.push({kind:item.kind,id:item.id,label:item.label,state,version:item.version});
  }
  return result;
}

function undoRestorations(ledger,{tombstones,refused}) {
  const possible={...ledger.undoTombstones};
  for(const op of ledger.queue) {
    if(refused.has(op.key)) continue;
    if(op.undoOf) possible[op.key]={version:op.baseVersion+1,mutationId:op.opId};
    else delete possible[op.key];
  }
  return Object.fromEntries(Object.entries(possible).filter(([key,info])=>info.version===tombstones[key]));
}

// An import must see a manual deletion even while it is still in the outbox.
// Older queues may have captured the row but predate compact fingerprints.
function deletedImportEvidence(ledger, projection,undoable=undoRestorations(ledger,projection)) {
  const matches={...ledger.deletedImportMatches}, before={}, visible={...ledger.entries};
  for (const op of ledger.queue) {
    if (op.key==='plan' || projection.refused.has(op.key)) continue;
    const previous=op.before || visible[op.key];
    const known=op.deletedMatch || previous?.statementMatch || matches[op.key];
    delete matches[op.key]; delete before[op.key];
    if (op.value!==null) visible[op.key]=op.value;
    else {
      delete visible[op.key];
      if (!op.undoOf) {
        if (validMatch(known)) matches[op.key]=known;
        else if (previous) before[op.key]=previous;
      }
    }
  }
  const manual=key=>own(projection.tombstones,key) && !projection.entries[key] && !own(undoable,key);
  return {
    deletedImportMatches:Object.fromEntries(Object.entries(matches).filter(([key,v])=>manual(key) && validMatch(v)).map(([key,v])=>[key.slice(6),v])),
    pendingDeletedEntries:Object.entries(before).filter(([key])=>manual(key)).map(([,entry])=>entry),
  };
}

// The server limits every write to 64 KiB. Measure UTF-8 bytes so imported
// notes in any language fit. A repeated key or a versioned edit is a barrier.
function* writeGroups(queue) {
  const encoder = new TextEncoder();
  let group = [], keys = new Set(), bytes = 80;
  for (const op of queue) {
    const create = op.key !== 'plan' && op.baseVersion === 0 && op.value !== null;
    const size = create ? encoder.encode(JSON.stringify(op.value)).length + (op.tracked || op.receiptId ? op.opId.length : 0) +
      (op.removalReview?.length || 0) + (guardedImport(op) && !op.value.statementMatch ? 84 : 0) + 8 : 0;
    if (group.length && (!create || group.length >= 32 || keys.has(op.key) || bytes + size > 65536)) {
      yield group;
      group = []; keys = new Set(); bytes = 80;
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
    const projection=projected(this.ledger);
    const { entries, plan, planVersion, tombstones } = projection;
    const undoable=undoRestorations(this.ledger,projection);
    const conflicts = Object.entries(this.ledger.blocked).map(([id, info]) => {
      const held=projection.refused.get(id);
      const local = held?.local || (id === 'plan' ? plan : entries[id] || null);
      const removals=held?.removalHold ? Object.entries(this.ledger.deletedImportMatches||{}).filter(([,m])=>m===info.sourceMatch)
        .map(([key])=>({id:key.slice(6),version:this.ledger.tombstones?.[key]})) : undefined;
      return { id, kind: id === 'plan' ? 'plan' : 'entry', local, ...info, ...held, removals,
        label: local?.label || info.remote?.label || (id === 'plan' ? 'Savings plan' : 'Deleted transaction') };
    });
    return clone({
      entries: Object.values(entries).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)),
      plan, planVersion, status: this.status, pending: this.ledger.queue.length,
      workspaceId:this.scope || null,lastImport:importSummary(this.ledger,entries),
      ...deletedImportEvidence(this.ledger,projection,undoable),
      lastRestore:restoreSummary(this.ledger.restoreReceipts?.[this.ledger.lastRestoreId],projection),
      manuallyDeletedIds:Object.keys(tombstones).filter(key=>!own(undoable,key)).map(key=>key.slice(6)),
      undoRestorableIds:Object.fromEntries(Object.entries(undoable).map(([key,info])=>[key.slice(6),info.version])),
      blockedEntryIds:Object.keys(this.ledger.blocked).filter(key=>key.startsWith('entry:')).map(key=>key.slice(6)),
      identityMismatch:!!this.identityMismatch,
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
      if (this.paired) await this.activateMobile(status);
      else await this.activate(meta?.scope || unbound);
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
  async activateMobile(status,{explicit=false}={}) {
    const base=this.mobileScope(status.fingerprint);
    const meta=await this.store.read(this.metaKey());
    let hostId=status.hostId;
    if (!hostId && explicit) hostId=(await this.request('GET','/api/state')).hostId;
    if (explicit && !hostId) throw new Error('The paired computer did not identify its ledger.');
    let scope;
    const legacy=await this.store.read(base);
    if (hostId) {
      // Keep a legacy pin-only key when its previously verified identity
      // matches. A new ledger served under the same certificate starts clean.
      const canonical=base+':'+encodeURIComponent(hostId);
      const keepLegacy=legacy?.hostId===hostId && (meta?.scope===base || !await this.store.read(canonical));
      scope=keepLegacy ? base : canonical;
    } else {
      // An older native bridge can omit hostId while offline. Its last known
      // workspace remains readable. Verify identity before transmitting edits.
      const previous=meta?.scope;
      if (previous===base || previous?.startsWith(base+':')) scope=previous;
      else scope=legacy || (previous && previous!==unbound) ? base : unbound;
    }
    this.peer={fingerprint:status.fingerprint,url:status.url||'',label:status.hostLabel||''};
    this.authorizedHost=hostId || undefined;
    await this.activate(scope,hostId);
  }
  async activate(scope,hostId) {
    const metaKey = this.metaKey();
    const keys = [...new Set([scope, metaKey, ...(this.platform === 'android' ? [unbound] : [])])];
    const ledger = await this.store.change(keys, values => {
      const ledger = values[scope] || newLedger();
      const writes = { [scope]: ledger, [metaKey]: { scope } };
      if (hostId) {
        if (ledger.hostId && ledger.hostId!==hostId) throw new Error('The selected ledger identity changed.');
        ledger.hostId=hostId;
      }
      if (this.peer && scope!==unbound) ledger.peer={...ledger.peer,...Object.fromEntries(Object.entries(this.peer).filter(([,v])=>!!v))};
      // Only never-paired records travel to the first computer. Records made
      // after unpairing belong to the old computer's retained workspace.
      const draft=values[unbound];
      const localDraft=draft && !draft.hostId && !draft.planVersion && !Object.keys(draft.entries).length &&
        !Object.keys(draft.tombstones||{}).length && !Object.keys(draft.blocked).length;
      if (this.platform === 'android' && hostId && scope !== unbound && values[metaKey]?.scope===unbound && localDraft) {
        ledger.queue.push(...draft.queue);
        if (draft.lastImport) ledger.lastImport=draft.lastImport;
        if (draft.restoreReceipts) {
          ledger.restoreReceipts={...ledger.restoreReceipts,...draft.restoreReceipts};
          ledger.lastRestoreId=draft.lastRestoreId;
        }
        writes[unbound] = null;
      }
      return { writes, value: ledger };
    });
    this.scope = scope;
    this.ledger = ledger;
  }
  async recoveryWorkspaces() {
    if (this.platform!=='android') return [];
    const keys=await this.store.keys();
    const result=[];
    for (const id of keys) {
      if(typeof id!=='string' || !id.startsWith('android:') || id===this.scope) continue;
      const ledger=await this.store.read(id);
      if(!ledger?.entries || !Array.isArray(ledger.queue)) continue;
      const projection=projected(ledger);
      const entryCount=Object.keys(projection.entries).length;
      if (!entryCount && !ledger.queue.length && !projection.planVersion && !Object.keys(projection.tombstones).length &&
        !Object.keys(ledger.blocked).length && !ledger.lastImport && !ledger.lastRestoreId) continue;
      result.push({id,hostId:ledger.hostId||null,label:ledger.peer?.label || ledger.peer?.url || (id===unbound?'Unpaired phone ledger':'Previous Windows ledger'),
        url:ledger.peer?.url || null,lastSync:ledger.lastSync,entryCount,pending:ledger.queue.length,conflicts:Object.keys(ledger.blocked).length});
    }
    return result.sort((a,b)=>(b.lastSync||'').localeCompare(a.lastSync||''));
  }
  async exportRecovery(id) {
    if(this.platform!=='android' || typeof id!=='string' || !id.startsWith('android:')) throw new Error('Choose a saved phone workspace.');
    const ledger=await this.store.read(id);
    if(!ledger?.entries || !Array.isArray(ledger.queue)) throw new Error('This workspace is no longer available.');
    const current={...ledger.entries};
    let plan=ledger.plan;
    const pendingOperations=ledger.queue.map(op=>{
      const isPlan=op.key==='plan';
      const captured=own(op,'before');
      const before=captured?op.before:isPlan?plan:current[op.key]||null;
      const operation=isPlan?'plan':op.value===null?'delete':op.restore?'restore':op.baseVersion===0?'create':'update';
      if(isPlan) plan={...plan,...op.value};
      else if(op.value===null) delete current[op.key];
      else current[op.key]={...op.value,version:op.baseVersion+1};
      return {operation,id:isPlan?'plan':op.key.slice(6),opId:op.opId,baseVersion:op.baseVersion,before,
        beforeSource:captured?'recorded-at-edit':'reconstructed-from-local-cache',value:op.value,
        ...(own(op,'removalReview')?{removalReview:op.removalReview}:{}),
        ...(op.undoOf?{undoOf:op.undoOf}:{}),...(op.restoreOf?{restoreOf:op.restoreOf}:{}),...(op.receiptId?{restoreReceipt:op.receiptId}:{})};
    });
    const projection=projected(ledger);
    const conflicts=Object.fromEntries(Object.entries(ledger.blocked).map(([key,info])=>[key,{...info,...projection.refused.get(key)}]));
    return clone({format:'daymark-workspace-recovery',version:1,createdAt:new Date().toISOString(),workspaceId:id,
      hostId:ledger.hostId||null,lastSync:ledger.lastSync,hostLabel:ledger.peer?.label||null,url:ledger.peer?.url||null,
      entries:Object.values(projection.entries),plan:projection.plan,planVersion:projection.planVersion,pendingOperations,
      conflicts,tombstones:Object.fromEntries(Object.entries(projection.tombstones).map(([key,version])=>[key.slice(6),version]))});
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
  async addChange(key, value, expected, deletedMatch) {
    let version;
    await this.edit(ledger => {
      if (own(ledger.blocked, key)) throw new Error('Resolve the existing sync conflict first.');
      const current = projected(ledger);
      const baseVersion = key === 'plan' ? current.planVersion : current.entries[key]?.version || 0;
      if (expected !== undefined && expected !== baseVersion) throw new Error('This item changed. Reopen it to edit the latest version.');
      if (value === null && !baseVersion) throw new Error('This transaction was already removed.');
      if (key==='plan') value=validatePlan({...current.plan,...value});
      else if(value && current.entries[key]?.statementMatch) {
        const original=current.entries[key].statementMatch;
        if (value.statementMatch && value.statementMatch!==original) throw new Error('The original statement fingerprint cannot be changed.');
        value.statementMatch=original;
      }
      const op={opId:this.uuid(),key,value,baseVersion};
      if (key==='plan' || value===null) op.before=key==='plan'?current.plan:current.entries[key];
      if (validMatch(deletedMatch)) op.deletedMatch=deletedMatch;
      ledger.queue.push(op);
      version = baseVersion + 1;
    });
    this.schedule();
    return version;
  }
  async saveEntry(input) {
    const entry = validateEntry(input, input.id || this.uuid());
    if (!entry.statementMatch && importedID(entry.id)) {
      const scope=this.scope,ledger=scope && await this.store.read(scope);
      const prior=ledger && projected(ledger).entries[entryKey(entry.id)];
      entry.statementMatch=await originalMatch(prior||entry);
      if(scope!==this.scope) throw new Error('The active ledger changed. Reopen the entry.');
    }
    const version = await this.addChange(entryKey(entry.id), entry, input.version ?? 0);
    return { ...entry, version };
  }
  // Statement imports are one durable local action, including the final check
  // for rows just added by another window. Existing row IDs retain their edits.
  async importEntries(inputs, {name,manualDeletionMatches,manualDeletionVersions} = {}) {
    const totals=await this.queueImported(inputs,{name,backup:false,manualDeletionMatches,manualDeletionVersions});
    return totals.added+totals.restored;
  }
  async restoreEntries(inputs) { return this.queueImported(inputs,{backup:true}); }
  async restoreBackup(inputs,{name='Ledger backup',plan,planVersion,expectedTombstones,workspaceId}={}) {
    if (workspaceId && workspaceId!==this.scope) throw new Error('The active ledger changed. Reopen the backup to review it again.');
    const {summary}=await this.queueImported(inputs,{backup:true,receipt:{name,plan,planVersion,expectedTombstones}});
    return summary;
  }
  getRestoreReceipt(id) {
    return clone(restoreSummary(this.ledger.restoreReceipts?.[id],projected(this.ledger)));
  }
  async queueImported(inputs,{name,backup,receipt,manualDeletionMatches,manualDeletionVersions}) {
    const entries=inputs.map(input=>validateEntry(input,input.id));
    const result={added:0,restored:0,skipped:0};
    const scope=this.scope;
    await Promise.all(entries.filter(e=>!e.statementMatch && (!backup || importedID(e.id))).map(async e=>{e.statementMatch=await originalMatch(e);}));
    const sourceMatches=new Set(entries.map(e=>e.statementMatch).filter(Boolean));
    const reviewed=await reviewTokens(Object.fromEntries(Object.entries(manualDeletionMatches||{}).filter(([,m])=>sourceMatches.has(m))),manualDeletionVersions||{});
    let reviewedPending;
    if (manualDeletionMatches && sourceMatches.size) {
      const latest=await this.store.read(scope);
      const pending=deletedImportEvidence(latest,projected(latest)).pendingDeletedEntries;
      reviewedPending=new Map(await Promise.all(pending.map(async e=>[JSON.stringify([e.id,e.date,e.kind,e.amountCents,e.label]),await originalMatch(e)])));
    }
    await this.edit(ledger=>{
      const current=projected(ledger), seen=new Set(Object.keys(current.entries));
      if(scope!==this.scope) throw new Error('The active ledger changed. Reopen the import.');
      const evidence=deletedImportEvidence(ledger,current);
      if (reviewedPending) {
        const matches=Object.entries(evidence.deletedImportMatches);
        const stale=()=>{
          const error=new Error('A ledger deletion changed. Review the statement matches again.');
          error.code='IMPORT_DELETIONS_CHANGED'; throw error;
        };
        for (const e of evidence.pendingDeletedEntries) {
          const match=reviewedPending.get(JSON.stringify([e.id,e.date,e.kind,e.amountCents,e.label]));
          if (!match) stale();
          matches.push([e.id,match]);
        }
        for(const [id,match] of matches) {
          if(sourceMatches.has(match) && (!own(manualDeletionMatches,id) || manualDeletionMatches[id]!==match ||
              (manualDeletionVersions && manualDeletionVersions[id]!==current.tombstones[entryKey(id)]))) stale();
        }
        const currentMatches=new Map(matches);
        for(const [id,match] of Object.entries(manualDeletionMatches)) {
          if(sourceMatches.has(match) && currentMatches.get(id)!==match) stale();
        }
      }
      const latest=new Map(ledger.queue.map(op=>[op.key,op]));
      const manifest=name ? {id:this.uuid(),name:String(name).slice(0,255),createdAt:new Date().toISOString(),items:{}} : null;
      const record=receipt ? {id:this.uuid(),name:String(receipt.name).slice(0,255),createdAt:new Date().toISOString(),items:[],planQueued:false} : null;
      function track(op,kind,id,label) {
        if (!record) return;
        op.receiptId=record.id; op.receiptItem=op.opId;
        record.items.push({ref:op.opId,kind,id,label,state:'queued',version:op.baseVersion+1});
      }
      for (const entry of entries) {
        const key=entryKey(entry.id), version=current.tombstones[key]||0;
        const previous=latest.get(key);
        const undo=previous?.undoOf ? {version:previous.baseVersion+1,mutationId:previous.opId} : ledger.undoTombstones?.[key];
        const previouslyDeleted=receipt?.expectedTombstones;
        if (previouslyDeleted && (own(previouslyDeleted,entry.id)?previouslyDeleted[entry.id]:0)!==version) {result.skipped++;continue;}
        // Ordinary statement reimports may revive only the exact deletion
        // caused by undo. A backup explicitly restores any observed tombstone.
        if (seen.has(key) || ledger.blocked[key] || (version && !backup && undo?.version!==version)) {result.skipped++;continue;}
        // The host restores the original source fingerprint from a manual
        // tombstone. Carry it in the offline projection before the first sync.
        if (version && own(evidence.deletedImportMatches,entry.id)) entry.statementMatch=evidence.deletedImportMatches[entry.id];
        const op={opId:this.uuid(),key,value:entry,baseVersion:version};
        if (backup) op.backup=true;
        else op.removalReview=reviewed.get(entry.statementMatch)||'';
        if (version) {op.restore=true;if(!backup) op.restoreOf=undo.mutationId;}
        if (manifest) {op.tracked=true;manifest.items[key]={mutationId:op.opId,version:version+1,state:'queued'};}
        track(op,'entry',entry.id,entry.label);
        seen.add(key);ledger.queue.push(op);
        result[version?'restored':'added']++;
      }
      if (manifest && result.added+result.restored) ledger.lastImport=manifest;
      if (record) {
        if (receipt.plan!==undefined) {
          if (ledger.blocked.plan || receipt.planVersion!==current.planVersion) throw new Error('The savings plan changed. Reopen the backup to review it again.');
          const op={opId:this.uuid(),key:'plan',value:validatePlan({...current.plan,...receipt.plan}),before:current.plan,baseVersion:current.planVersion};
          track(op,'plan','plan','Savings plan'); ledger.queue.push(op);record.planQueued=true;
        }
        Object.assign(record,result);
        ledger.restoreReceipts ||= {};
        ledger.restoreReceipts[record.id]=record; ledger.lastRestoreId=record.id;
        result.summary=restoreSummary(record,projected(ledger));
      }
    },scope);
    if (result.added+result.restored || receipt?.plan!==undefined) this.schedule();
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
              const refused=current.refused.get(key);
              if (refused) retainRefusal(ledger,key,refused);
              ledger.queue=ledger.queue.filter(op=>op.opId!==item.mutationId); delete ledger.blocked[key];
            }
          }
          item.state='skipped';result.skipped++;continue;
        }
        ledger.queue.push({opId:this.uuid(),key,value:null,before:current.entries[key],baseVersion:item.version,undoOf:item.mutationId});
        item.state='undoQueued';result.removed++;
      }
      record.undoRequested=true;
    });
    this.schedule(); return result;
  }
  async deleteEntry(id, version) {
    const scope=this.scope,key=entryKey(id);
    const stored=scope && await this.store.read(scope);
    if (!stored) throw new Error('Open this ledger first.');
    const current=projected(stored).entries[key];
    if (!current) throw new Error('This transaction was already removed.');
    const deletedMatch=await originalMatch(current);
    if (scope!==this.scope) throw new Error('The active ledger changed. Reopen the entry.');
    await this.addChange(key,null,version ?? current?.version,deletedMatch);
  }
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
      // Native credentials may already point to the new host if activation
      // fails. Do not resume writes using the previous workspace in that case.
      this.paired=false;
      await this.activateMobile(result,{explicit:true});
      this.identityMismatch=false;
      this.paired = true; this.status = 'syncing'; this.error = ''; this.emit();
    });
    await this.sync();
    return this.snapshot();
  }
  async unpair() {
    if (this.platform !== 'android') throw new Error('Unpair from the Android app.');
    await this.serialized(async () => {
      await this.request('POST', '/native/unpair', {});
      this.paired = false; this.status = 'local'; this.error = ''; this.identityMismatch=false; this.emit();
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
  async remoteState() {
    let server;
    try {server=await this.request('GET', '/api/state');}
    catch(error) {if(this.platform==='android' && error.status===409) this.identityMismatch=true; throw error;}
    if (!server.hostId || !Array.isArray(server.entries) || !Number.isInteger(server.planVersion) || !server.plan)
      throw new Error('Windows returned an incomplete ledger.');
    return server;
  }
  async pull(scope,remote) {
    const server=remote||await this.remoteState();
    const modern=own(server,'deletedImportMatches');
    if (modern && (!server.deletedImportMatches || typeof server.deletedImportMatches!=='object' || Array.isArray(server.deletedImportMatches) ||
      Object.values(server.deletedImportMatches).some(hash=>!validMatch(hash)))) throw new Error('Windows returned invalid deletion fingerprints.');
    if (server.entries.some(e=>e.statementMatch!==undefined && !validMatch(e.statementMatch))) throw new Error('Windows returned an invalid statement fingerprint.');
    const previous=this.ledger;
    // A pre-upgrade host can tell us that a known row was deleted without
    // recording its hash. Derive one only from its immediately preceding version.
    const inferred=new Map();
    await Promise.all(Object.entries(server.tombstones||{}).map(async([id,version])=>{
      const key=entryKey(id), row=previous.entries[key];
      if (row?.version===version-1 && !own(server.undoTombstones||{},id) && !own(server.deletedImportMatches||{},id))
        inferred.set(key,await originalMatch(row));
    }));
    const knownMatches={...server.deletedImportMatches};
    if (!modern) for (const [id,version] of Object.entries(server.tombstones||{})) {
      const key=entryKey(id);
      if (server.undoTombstones?.[id]?.version===version) continue;
      const match=inferred.get(key)||(previous.tombstones?.[key]===version && previous.deletedImportMatches?.[key]);
      if (validMatch(match)) knownMatches[id]=match;
    }
    const heldMatches=new Set(Object.values(previous.blocked).filter(c=>c.removalHold).map(c=>c.sourceMatch));
    const latestReviews=await reviewTokens(Object.fromEntries(Object.entries(knownMatches).filter(([,m])=>heldMatches.has(m))),server.tombstones||{});
    await this.edit(ledger => {
      if ((this.authorizedHost && this.authorizedHost !== server.hostId) || (ledger.hostId && ledger.hostId !== server.hostId)) {
        this.identityMismatch=this.platform==='android';
        throw new Error('The Windows ledger identity changed. Reopen Daymark or pair the correct computer.');
      }
      ledger.hostId = server.hostId;
      this.identityMismatch=false;
      if (this.platform==='android' && server.discovery?.hostLabel) ledger.peer={...ledger.peer,label:server.discovery.hostLabel};
      const priorEntries=ledger.entries, priorTombstones=ledger.tombstones||{},priorMatches=ledger.deletedImportMatches||{};
      ledger.entries = Object.fromEntries(server.entries.map(entry => {
        const key=entryKey(entry.id), original=priorEntries[key]?.statementMatch;
        return [key,!entry.statementMatch && validMatch(original)?{...entry,statementMatch:original}:entry];
      }));
      ledger.supportsRecovery = server.supportsRecovery===true;
      ledger.supportsImportMatches=modern;
      ledger.supportsRemovalReview=server.supportsRemovalReview===true;
      ledger.supportsPlanMutationIds=server.supportsPlanMutationIds===true;
      if (server.tombstones) ledger.tombstones=Object.fromEntries(Object.entries(server.tombstones).map(([id,version])=>[entryKey(id),version]));
      else if (ledger.tombstones) for(const key of Object.keys(ledger.entries)) delete ledger.tombstones[key];
      if (server.undoTombstones) ledger.undoTombstones=Object.fromEntries(Object.entries(server.undoTombstones).map(([id,info])=>[entryKey(id),info]));
      const matches={};
      for (const [key,version] of Object.entries(ledger.tombstones||{})) {
        if(ledger.undoTombstones?.[key]?.version===version) continue;
        const id=key.slice(6);
        const hash=(own(server.deletedImportMatches||{},id)?server.deletedImportMatches[id]:null) ||
          (priorTombstones[key]===version?priorMatches[key]:null) || inferred.get(key);
        if(validMatch(hash))matches[key]=hash;
      }
      ledger.deletedImportMatches=matches;
      ledger.plan = { ...initialPlan, ...server.plan, monthlyLimits:server.plan.monthlyLimits||{}, recurringEntries:server.plan.recurringEntries||[] };
      ledger.planVersion = server.planVersion;
      for (const [key, conflict] of Object.entries(ledger.blocked)) {
        const remote = key === 'plan' ? ledger.plan : ledger.entries[key] || null;
        conflict.remote = remote;
        if (conflict.removalHold && heldMatches.has(conflict.sourceMatch) && server.tombstones && (modern || latestReviews.has(conflict.sourceMatch))) {
          conflict.removalReview=latestReviews.get(conflict.sourceMatch)||'';
        }
        if (remote) {conflict.version = key === 'plan' ? ledger.planVersion : remote.version;conflict.deleted=false;}
        else if (ledger.tombstones?.[key]) {conflict.version=ledger.tombstones[key];conflict.deleted=true;}
        else if (server.tombstones && key!=='plan') {conflict.version=0;conflict.deleted=false;}
      }
      ledger.lastSync = new Date().toISOString();
    }, scope);
  }
  async wireEntry(op) {
    let entry=op.value;
    if (this.ledger.supportsImportMatches && guardedImport(op) && !entry.statementMatch)
      entry={...entry,statementMatch:await originalMatch(entry)};
    return publicEntry(entry,this.ledger.supportsImportMatches);
  }
  async sendOne(op) {
    const plan = op.key === 'plan';
    const path = plan ? '/api/plan' : (op.restore ? '/api/restore/' : '/api/entries/') + op.key.slice('entry:'.length);
    const body = {baseVersion:op.baseVersion};
    if (op.value !== null) body[plan ? 'plan' : 'entry'] = plan ? op.value : await this.wireEntry(op);
    if(this.ledger.supportsRemovalReview && guardedImport(op)) body.removalReview=op.removalReview||'';
    if (plan && op.receiptId && this.ledger.supportsPlanMutationIds) body.mutationId=op.opId;
    const deletedMatch=op.value===null && !op.undoOf ?
      op.deletedMatch || await originalMatch(op.before || this.ledger.entries[op.key]) || this.ledger.deletedImportMatches?.[op.key] : undefined;
    if (op.undoOf && !this.ledger.supportsRecovery) throw new Error('Update Daymark on Windows to safely undo this statement import.');
    if (this.ledger.supportsRecovery && !plan && (op.tracked || op.undoOf || op.restore || op.receiptId)) {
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
      const minimum=plan && result.existing===true ? 0 : 1;
      if (!Number.isSafeInteger(result.version) || result.version < minimum) throw new Error('Windows did not confirm the saved version.');
      return {op, version:result.version, existing:result.existing===true, deletedMatch};
    } catch (error) {
      if (![400, 404, 409, 422].includes(error.status)) throw error;
      return {op, error:error.message, version:error.data?.version, deleted:error.data?.deleted, status:error.status,
        removalReview:error.data?.removalReview};
    }
  }
  async checkpoint(receipts, scope) {
    const confirmed = new Map(receipts.map(r => [r.op.opId, r]));
    await Promise.all(receipts.filter(r=>r.status===409 && validMatch(r.removalReview)).map(async r=>{
      r.sourceMatch=await originalMatch(r.op.value);
    }));
    await this.edit(ledger => {
      const cancelUndos=new Set(), queuedUndos=new Set(ledger.queue.filter(op=>op.undoOf).map(op=>op.undoOf));
      const receiptItems=new Map();
      for(const op of ledger.queue) {
        const group=ledger.restoreReceipts?.[op.receiptId];
        if (group && !receiptItems.has(group.id)) receiptItems.set(group.id,new Map(group.items.map(item=>[item.ref,item])));
      }
      ledger.queue = ledger.queue.filter(op => {
        if (op.undoOf && cancelUndos.has(op.undoOf)) return false;
        const receipt = confirmed.get(op.opId);
        if (!receipt) return true;
        const item=ledger.lastImport?.items[op.key];
        const isSource=item?.mutationId===op.opId;
        const isUndo=op.undoOf && item?.mutationId===op.undoOf;
        if (!receipt.error) {
          commitValue(ledger, op, receipt.version,receipt.deletedMatch);
          const restored=receiptItems.get(op.receiptId)?.get(op.receiptItem);
          if (restored) {restored.state=receipt.existing?'alreadyOnWindows':'acknowledged';restored.version=receipt.version;}
          if(op.key==='plan' && receipt.existing && receipt.version===op.baseVersion) {
            // An unchanged plan consumes no server version. Only shift the
            // contiguous local edits that predicted a version for this write.
            let expected=op.baseVersion+1;
            for(const later of ledger.queue.slice(ledger.queue.indexOf(op)+1)) {
              if(later.key!=='plan') continue;
              if(later.baseVersion!==expected) break;
              later.baseVersion--;expected++;
            }
          }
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
        const plan=op.key==='plan',remote=plan?ledger.plan:ledger.entries[op.key]||null;
        const conflict={
          remote,version:receipt.version??(plan?ledger.planVersion:remote?.version||0),
          deleted:receipt.deleted??(!remote&&!plan && !guardedImport(op)),reason:receipt.error,status:receipt.status,
          ...(receipt.sourceMatch?{removalHold:true,removalReview:receipt.removalReview,sourceMatch:receipt.sourceMatch,opId:op.opId}:{}),
        };
        const refused=importRefusal(ledger,op,conflict);
        if (refused) {
          retainRefusal(ledger,op.key,refused);
          Object.assign(conflict,{remote:refused.remote,version:refused.version,deleted:refused.deleted});
        }
        if (op.tracked && queuedUndos.has(op.opId)) {
          if (isSource) item.state='skipped';
          cancelUndos.add(op.opId);
          return false; // The local import was undone before it reached Windows.
        }
        if (isSource) item.state='conflicts';
        for (const waiting of ledger.queue) {
          if (waiting.key!==op.key) continue;
          const restored=receiptItems.get(waiting.receiptId)?.get(waiting.receiptItem);
          if (restored) restored.state='conflicts';
        }
        ledger.blocked[op.key]=conflict;
        return true;
      });
    }, scope);
  }
  async sendCreates(ops) {
    const body={entries:await Promise.all(ops.map(op=>this.wireEntry(op)))};
    if(this.ledger.supportsRemovalReview && ops.some(guardedImport)) body.removalReviews=ops.map(op=>op.removalReview||'');
    if (this.ledger.supportsRecovery && ops.some(op=>op.tracked || op.receiptId)) body.mutationIds=ops.map(op=>op.tracked || op.receiptId?op.opId:'');
    const reply = await this.request('POST','/api/import',body);
    if (!Array.isArray(reply.receipts) || reply.receipts.length !== ops.length) throw new Error('Windows did not confirm the import.');
    return reply.receipts.map((receipt, i) => {
      if (receipt?.id !== ops[i].value.id || !Number.isSafeInteger(receipt.version) ||
        !(receipt.status === 200 && receipt.version === 1 || [400,409].includes(receipt.status) && receipt.version >= 0 && receipt.error)) {
        throw new Error('Windows returned an incomplete import confirmation.');
      }
      return {op:ops[i], version:receipt.version, error:receipt.error, deleted:receipt.deleted, existing:receipt.existing===true,
        status:receipt.status,removalReview:receipt.removalReview};
    });
  }
  async legacyRemovalHolds(ops,ledger) {
    if(ledger.supportsRemovalReview || !Object.keys(ledger.deletedImportMatches||{}).length) return [];
    const candidates=ops.filter(op=>guardedImport(op) && !ledger.entries[op.key]);
    if(!candidates.length) return [];
    const required=await reviewTokens(bareKeys(ledger.deletedImportMatches),bareKeys(ledger.tombstones));
    const held=[];
    for(const op of candidates) {
      const token=required.get(await originalMatch(op.value));
      if(!token || token===op.removalReview) continue;
      const version=ledger.tombstones?.[op.key]||0;
      // Exact-ID manual removals belong to the ordinary version guard.
      if(version && (!op.restoreOf || ledger.undoTombstones?.[op.key]?.mutationId!==op.restoreOf)) continue;
      held.push({op,removalReview:token,status:409,version,deleted:version>0,
        error:'A matching transaction was manually deleted. Review the removal before adding this statement row.'});
    }
    return held;
  }
  async exchange(scope) {
    this.status = 'syncing'; this.error = ''; this.emit();
    try {
      // Verify the peer and its ledger identity before sending a single edit.
      const initial=await this.remoteState();
      if (this.platform==='android' && !this.authorizedHost && this.peer) {
        if (this.ledger.hostId && this.ledger.hostId!==initial.hostId) {
          this.identityMismatch=true;
          throw new Error('This computer is serving a different ledger. Export pending work and pair with the new ledger explicitly.');
        }
        await this.activateMobile({...this.peer,hostId:initial.hostId});
        scope=this.scope;
      }
      await this.pull(scope,initial);
      const batch = this.ledger.queue.slice();
      let supportsImport = true;
      for (const group of writeGroups(batch)) {
        const current = this.ledger;
        const pending = new Map(current.queue.map(item => [item.opId,item]));
        let ops = group.map(op=>pending.get(op.opId)).filter(op=>op && !own(current.blocked,op.key));
        const held=await this.legacyRemovalHolds(ops,current);
        if(held.length) {
          await this.checkpoint(held,scope);
          const heldIds=new Set(held.map(r=>r.op.opId));
          ops=ops.filter(op=>!heldIds.has(op.opId));
        }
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
  async resolveConflict(key, choice, reviewedVersion, reviewedRemoval) {
    if (!['local', 'remote'].includes(choice)) throw new Error('Choose which version to keep.');
    await this.edit(ledger => {
      const stored=ledger.blocked[key];
      if (!stored) return;
      const related=ledger.queue.filter(op=>op.key===key),last=related.at(-1);
      const held=related.length && importRefusal(ledger,related[0],stored);
      const conflict={...stored,...held};
      if (reviewedVersion !== undefined && reviewedVersion !== conflict.version)
        throw new Error('Another device changed this item again. Reopen the conflict to review the latest version.');
      if (conflict.importRejected) {
        if (choice==='local') throw new Error(conflict.exactIdRemoved ?
          'This exact statement row was removed on Windows. Skip it to preserve the deletion.' :
          'Windows rejected this statement row. Skip the proposed import to keep the current ledger.');
        if (reviewedRemoval!==undefined || reviewedVersion!==conflict.version)
          throw new Error('This statement row changed. Reopen the review before skipping it.');
        retainRefusal(ledger,key,held);
      }
      if (conflict.removalHold) {
        if (conflict.removalReview!==reviewedRemoval || reviewedVersion!==conflict.version)
          throw new Error('The matching removals changed. Reopen the review to see the latest version.');
        const source=related.find(op=>op.opId===conflict.opId);
        if (!source) throw new Error('This statement row changed. Reopen Daymark to review it again.');
        const item=ledger.lastImport?.items[key];
        if(item?.mutationId===source.opId && item.state==='conflicts') item.state=choice==='local'?'queued':'skipped';
        for(const op of related) {
          const restored=ledger.restoreReceipts?.[op.receiptId]?.items.find(i=>i.ref===op.receiptItem);
          if(restored) {
            restored.state=choice==='local'?'queued':'keptWindows';
            if(choice==='remote') {restored.version=conflict.version;restored.explicitWindowsChoice=true;}
          }
        }
        if (choice==='local') {
          // Reuse the original create/conditional restore and mutation ID.
          // A subsequent write may still reject this reviewed version.
          source.removalReview=reviewedRemoval;
        } else ledger.queue=ledger.queue.filter(op=>op.key!==key);
        delete ledger.blocked[key];
        return;
      }
      let carry={};
      for (const op of ledger.queue.filter(op=>op.key===key && op.receiptId)) {
        const restored=ledger.restoreReceipts?.[op.receiptId]?.items.find(item=>item.ref===op.receiptItem);
        if (!restored) continue;
        if(choice==='remote') {restored.state='keptWindows';restored.version=conflict.version;restored.explicitWindowsChoice=true;}
        else if(op.opId!==last?.opId) restored.state='changed';
        else {restored.state='queued';restored.version=conflict.version+1;carry={receiptId:op.receiptId,receiptItem:op.receiptItem,backup:op.backup};}
      }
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
          ledger.queue.push({opId:this.uuid(),key,value,baseVersion,restore:true,...carry});return;
        }
        value = { ...value, id: this.uuid() }; newKey = entryKey(value.id); baseVersion = 0;
      }
      ledger.queue.push({ opId: this.uuid(), key: newKey, value, baseVersion, ...carry });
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

const maxCents = 100_000_000_000_000;
const moneyKeys = ['startingCents','monthlyIncomeCents','monthlyExpenseCents','cutCents','retirementCents','contributionCents','matchCents'];
const validDate = date => {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) return false;
  const time = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === date;
};
const bounded = (v, low, high) => Number.isSafeInteger(v) && v >= low && v <= high;
const validString = (v, length) => typeof v === 'string' && [...v].length <= length;

export function computerAddress(url) {
  let endpoint;
  try { endpoint = new URL(url); } catch { throw Error('Enter the HTTPS address shown on your computer.'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw Error('Use the HTTPS address shown on your computer, including its port.');
  }
  return endpoint.origin;
}
export function parsePairing(input) {
  let data = input;
  if (typeof input === 'string') {
    try {
      const trimmed = input.trim();
      if (trimmed.startsWith('{')) data = JSON.parse(trimmed);
      else {
        const link = new URL(trimmed);
        if (link.protocol !== 'daymark:' || link.host !== 'pair') throw Error();
        data = Object.fromEntries(link.searchParams);
      }
    } catch { throw Error('Paste the complete pairing link from Daymark on Windows.'); }
  }
  const {url, fingerprint, code} = data || {};
  const origin = computerAddress(url);
  const pin = typeof fingerprint === 'string' ? fingerprint.trim().replaceAll(':','').toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(pin)) throw Error('The computer fingerprint must contain all 64 hexadecimal characters.');
  const cleanCode = typeof code === 'string' ? code.trim() : '';
  if (!/^[A-Za-z0-9]{8}$/.test(cleanCode)) throw Error('The pairing code must contain eight letters or numbers.');
  return {url:origin, fingerprint:pin, code:cleanCode};
}

export function pairingLink(input) {
  return 'daymark://pair?' + new URLSearchParams(parsePairing(input)).toString();
}

function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !/^[a-zA-Z0-9_-]{1,80}$/.test(typeof e.id === 'string' ? e.id : '') ||
      !['expense','income'].includes(e.kind) || !bounded(e.amountCents,1,maxCents) || !validDate(e.date) ||
      !validString(e.label,180) || !e.label.trim() || !validString(e.category,80) || !e.category.trim() ||
      !validString(e.note ?? '',2000)) throw Error('The backup contains an invalid transaction.');
  const entry = {id:e.id, kind:e.kind, label:e.label.trim(), category:e.category.trim(), amountCents:e.amountCents,
    date:e.date, note:e.note ?? ''};
  if (Object.hasOwn(e,'statementMatch') && e.statementMatch !== '') {
    if (typeof e.statementMatch !== 'string' || !/^[0-9a-f]{64}$/.test(e.statementMatch)) {
      throw Error('The backup contains an invalid statement match on a transaction.');
    }
    entry.statementMatch = e.statementMatch;
  }
  return entry;
}

function cleanPlan(plan) {
  if (!plan || typeof plan !== 'object' || moneyKeys.some(k => !bounded(plan[k], k === 'startingCents' ? -maxCents : 0, maxCents)) ||
      !['week','month'].includes(plan.cutFrequency) || !Number.isFinite(plan.annualRate) || plan.annualRate < -99 ||
      plan.annualRate > 100 || !bounded(plan.years,1,100) || !['401k','roth'].includes(plan.accountType ?? '401k') ||
      (plan.savingsStartDate !== undefined && plan.savingsStartDate !== '' && !validDate(plan.savingsStartDate))) {
    throw Error('The savings plan in this backup is invalid.');
  }
  const clean = {...Object.fromEntries(moneyKeys.map(k=>[k,plan[k]])), cutFrequency:plan.cutFrequency,
    annualRate:plan.annualRate, years:plan.years, accountType:plan.accountType ?? '401k', savingsStartDate:plan.savingsStartDate ?? ''};
  if (Object.hasOwn(plan,'monthlyLimits')) {
    const limits = plan.monthlyLimits;
    if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.keys(limits).length>200) throw Error('The backup contains invalid monthly targets.');
    const pairs = Object.entries(limits).sort(([a],[b])=>a.localeCompare(b));
    for (const [key,amount] of pairs) {
      if (!validString(key,80) || !key.trim() || key.trim() !== key ||
        ['income','__proto__','prototype','constructor'].includes(key) || !bounded(amount,1,maxCents)) throw Error('The backup contains an invalid monthly target.');
    }
    clean.monthlyLimits = Object.fromEntries(pairs);
  }
  if (Object.hasOwn(plan,'recurringEntries')) {
    if (!Array.isArray(plan.recurringEntries) || plan.recurringEntries.length>100) throw Error('The backup contains invalid recurring entries.');
    const seen = new Set();
    clean.recurringEntries = plan.recurringEntries.map(template=>{
      if (!template || typeof template.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(template.id) || seen.has(template.id) ||
        !['expense','income'].includes(template.kind) || !validString(template.label,180) || !template.label.trim() ||
        !validString(template.category,80) || !template.category.trim() || !bounded(template.amountCents,1,maxCents) ||
        !bounded(template.day,1,31) || typeof template.startMonth !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(template.startMonth)) {
        throw Error('The backup contains an invalid recurring entry.');
      }
      seen.add(template.id);
      const {id,kind,label,category,amountCents,day,startMonth} = template;
      return {id,kind,label:label.trim(),category:category.trim(),amountCents,day,startMonth};
    });
  }
  return clean;
}

export function makeBackup(snapshot, createdAt = new Date()) {
  return {format:'daymark-ledger', version:1, createdAt:createdAt.toISOString(),
    entries:snapshot.entries.map(cleanEntry), plan:cleanPlan(snapshot.plan)};
}

export function readBackup(json) {
  let data;
  try { data = JSON.parse(json); } catch { throw Error('This file does not contain valid JSON.'); }
  if (data?.format === 'daymark-workspace-recovery') {
    throw Error('This recovery file preserves the original ledger’s waiting edits and deletions. To bring entries into this ledger, choose Export portable backup in the original phone ledger’s recovery options, then review that backup here.');
  }
  if (data?.format !== 'daymark-ledger' || data.version !== 1 || !Array.isArray(data.entries)) {
    throw Error('Choose a version 1 Daymark ledger backup (.json).');
  }
  const entries = data.entries.map(cleanEntry);
  if (new Set(entries.map(e=>e.id)).size !== entries.length) throw Error('Two transactions in this backup have the same ID.');
  return {entries, plan:cleanPlan(data.plan)};
}

// A restore has its own durable receipt. Unrelated writes, an empty queue or
// a successful refresh say nothing about whether these particular values won.
export function restoreOutcome(receipt,platform,paired) {
  if (!receipt) return '';
  const parts = [];
  const changes = count => count + (count === 1 ? ' change' : ' changes');
  if (receipt.total > 0 && receipt.acknowledged === receipt.total) {
    parts.push('Confirmed on Windows.');
  } else if (receipt.acknowledged > 0) {
    parts.push(changes(receipt.acknowledged) + ' confirmed on Windows.');
  }
  if (receipt.alreadyOnWindows) {
    parts.push(receipt.alreadyOnWindows + (receipt.alreadyOnWindows===1 ? ' identical record was' : ' identical records were') + ' already on Windows.');
  }
  if (receipt.queued) {
    const state = platform === 'android' && !paired ? 'saved on this phone for its original ledger' : 'waiting for Windows confirmation';
    parts.push(changes(receipt.queued) + ' ' + state + '.');
  }
  if (receipt.conflicts) parts.push(changes(receipt.conflicts) + ' awaiting a decision in Changes to review.');
  if (receipt.keptWindows) parts.push('You kept the Windows version for ' + changes(receipt.keptWindows) + '.');
  if (receipt.retainedOnWindows) parts.push('The Windows version was retained for ' + changes(receipt.retainedOnWindows) + '. This older receipt records the outcome only.');
  if (receipt.changed) parts.push(changes(receipt.changed) + ' superseded by later edits or deletions.');
  if (receipt.skipped) parts.push(receipt.skipped + (receipt.skipped===1?' record skipped.':' records skipped.'));
  return parts.join(' ') || 'No changes were requested.';
}

export function recoveryExport(archive,expectedWorkspace,portable=false) {
  if (!archive || archive.format!=='daymark-workspace-recovery' || archive.version!==1 ||
      archive.workspaceId!==expectedWorkspace || !Array.isArray(archive.entries) || !Array.isArray(archive.pendingOperations)) {
    throw Error('This phone could not read the selected ledger.');
  }
  if (portable) return makeBackup(archive);
  // Native credentials and any unrelated service configuration must stay out
  // of this file, even if workspace metadata gains new fields in the future.
  const {format,version,createdAt,workspaceId,hostId,lastSync,hostLabel,url,
    entries,plan,planVersion,pendingOperations,conflicts,tombstones}=archive;
  return {format,version,createdAt,workspaceId,hostId,lastSync,hostLabel,url,
    entries,plan,planVersion,pendingOperations,conflicts,tombstones};
}

export function formerLedgerTitle(item) {
  const label = String(item.label || '').trim();
  if (label === 'Unpaired phone ledger') return 'Former phone ledger';
  // Older clients saved the LAN address or a generated machine name as the label.
  // These stay in the detailed export for troubleshooting.
  if (!label || label === item.hostId || label === item.id || label === item.url ||
      /^(?:https?:|android:|windows:|desktop-[a-z0-9]{7,}|laptop-[a-z0-9]{7,}|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?$)/i.test(label) ||
      /^[\da-f-]{16,}$/i.test(label) || ['Previous Windows ledger','Windows computer'].includes(label)) return 'Former Windows ledger';
  return 'Former ledger · ' + label;
}

const recoveryMoney = new Intl.NumberFormat(undefined,{style:'currency',currency:'USD'});
const money = cents => recoveryMoney.format(cents/100);

export function importConflictKind(conflict) {
  if (conflict.exactIdRemoved) return 'removed';
  if (conflict.removalHold || typeof conflict.removalReview==='string') return 'overlap';
  return conflict.importRejected ? 'rejected' : '';
}

function statementRowFacts(entry) {
  const amount=Number.isSafeInteger(entry?.amountCents) ? money(entry.amountCents) : '';
  const date=validDate(entry?.date) ? new Date(entry.date+'T00:00:00Z').toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric',timeZone:'UTC'}) : '';
  return {title:entry?.label || 'Statement transaction',amount,date,entryType:entry?.kind==='income'?'Income':'Expense'};
}

export function removedImportReview(conflict) {
  const kind=importConflictKind(conflict);
  const proposed=statementRowFacts(conflict.local);
  const windows=conflict.remote ? statementRowFacts(conflict.remote) : null;
  if (kind==='removed' || kind==='rejected') {
    const match=kind==='removed' ? 'Windows already removed this exact statement row.'
      : windows ? 'Windows already has an entry for this statement reference.' : 'Windows rejected this statement row.';
    const totals=conflict.local?.kind==='income' ? 'income totals' : 'spending totals';
    const hint='This proposed row is excluded from '+totals+' and portable backups. Skip it to finish this review.';
    return {heading:'Review excluded statement row',match,proposed,windows,addLabel:null,
      hint:conflict.awaitingRemote ? hint+' Connect to Windows to see the current transaction.' : hint};
  }
  const type=conflict.local?.kind==='income' ? 'deposit' : 'purchase';
  const match=conflict.removalReview ? 'A removed '+type+' on Windows matches this statement row.' : 'Windows no longer reports a matching removal.';
  return {heading:'Review statement match',match,proposed,windows:null,addLabel:'Add as separate '+type,
    hint:conflict.removalReview?'Skip this row if it repeats the removed payment. Add it if it was a separate payment.':'Choose whether to skip this row or add it as a separate payment.'};
}

const planAmounts = {
  monthlyIncomeCents:'Monthly income',monthlyExpenseCents:'Monthly expenses',startingCents:'Starting balance',
  cutCents:'Spending cut',contributionCents:'Monthly contribution',matchCents:'Monthly employer match',retirementCents:'Retirement balance',
};
function recoveryItem(op) {
  const before=op.before, value=op.value;
  if (op.operation==='plan') {
    const fields=Object.entries(planAmounts).filter(([key])=>Number.isSafeInteger(value?.[key]) && before?.[key]!==value[key]);
    const amounts=fields.slice(0,2).map(([key,label])=>label + ' ' + money(value[key]));
    if (fields.length>2) amounts.push('and more');
    return {title:'Update savings plan',detail:amounts.join(' · ') || 'Savings and retirement settings'};
  }
  const action={create:'Add',update:'Edit',restore:'Restore',delete:'Delete'}[op.operation] || 'Change';
  const entry=op.operation==='delete' ? before : value;
  const amount=entry?.amountCents;
  const kind=entry?.kind==='expense'?'Expense':entry?.kind==='income'?'Income':'';
  let price=Number.isSafeInteger(amount) ? money(amount) : '';
  if (price && op.operation==='update' && Number.isSafeInteger(before?.amountCents) && before.amountCents!==amount) {
    price=money(before.amountCents) + ' to ' + price;
  }
  const detail=[kind,price,entry?.date].filter(Boolean).join(' · ');
  return {title:action + ' ' + (entry?.label || 'transaction'),detail:detail || 'Earlier transaction details unavailable'};
}

export function recoveryPreview(archive) {
  const operations=archive.pendingOperations || [];
  const items=operations.slice(0,5).map(recoveryItem);
  return {items,total:operations.length};
}

export function previewBackup(backup, snapshot) {
  const seen = new Map(snapshot.entries.map(e=>[e.id,e]));
  const missing = backup.entries.filter(e=>!seen.has(e.id));
  const fresh = [], deleted = [];
  for (const e of missing) (Object.hasOwn(snapshot.tombstones || {},e.id) ? deleted : fresh).push(e);
  const existing = backup.entries.length - missing.length;
  // Statement fingerprints can be absent in older exports. They describe
  // import provenance and do not count as a user edit in the review.
  const fields=['kind','label','category','amountCents','date','note'];
  const changed = backup.entries.filter(entry=>{
    if (!seen.has(entry.id)) return false;
    const current=cleanEntry(seen.get(entry.id));
    return fields.some(field=>current[field]!==entry[field]);
  }).length;
  // Older backups predate targets and recurring entries. Keep those current
  // fields unless the file explicitly supplied replacements, including {} / [].
  const currentPlan = cleanPlan(snapshot.plan);
  const restorePlan = cleanPlan({...currentPlan,...backup.plan});
  return {fresh,deleted,existing,changed,restorePlan,planDiffers:JSON.stringify(currentPlan) !== JSON.stringify(restorePlan)};
}

export function transactionCSV(snapshot) {
  function quoted(text) {
    // Quotes escape delimiters; a leading apostrophe also neutralizes formulas,
    // even when a spreadsheet trims whitespace before interpreting the cell.
    let value = String(text);
    if (/^[\s\u0000-\u001f\u007f-\u009f]*[=+@\-＝＋＠－]/u.test(value) || /^[\t\r\n]/u.test(value)) value = "'" + value;
    return '"' + value.replaceAll('"','""') + '"';
  }
  const lines = ['Date,Description,Category,Debit,Credit,Note'];
  for (const input of snapshot.entries) {
    const e = cleanEntry(input);
    const amount = (e.amountCents / 100).toFixed(2);
    lines.push([e.date,quoted(e.label),quoted(e.category),e.kind === 'expense' ? amount : '',
      e.kind === 'income' ? amount : '',quoted(e.note)].join(','));
  }
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}

export function backupDue(snapshot,history,now=Date.now()) {
  if (!snapshot.workspaceId || snapshot.demo || (!snapshot.entries.length && !snapshot.planVersion)) return false;
  const day = 86_400_000;
  const last = Date.parse(history?.savedAt), snoozed = Date.parse(history?.snoozedAt);
  return !(last <= now && now-last < 30*day) && !(snoozed <= now && now-snoozed < 7*day);
}

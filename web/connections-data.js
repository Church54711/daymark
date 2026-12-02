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
  return {id:e.id, kind:e.kind, label:e.label.trim(), category:e.category.trim(), amountCents:e.amountCents,
    date:e.date, note:e.note ?? ''};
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
  if (receipt.queued) {
    const state = platform === 'android' && !paired ? 'saved on this phone for its original ledger' : 'waiting for Windows confirmation';
    parts.push(changes(receipt.queued) + ' ' + state + '.');
  }
  if (receipt.conflicts) parts.push(changes(receipt.conflicts) + ' awaiting a decision in Changes to review.');
  if (receipt.keptWindows) parts.push('You kept the Windows version for ' + changes(receipt.keptWindows) + '.');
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

export function previewBackup(backup, snapshot) {
  const seen = new Map(snapshot.entries.map(e=>[e.id,e]));
  const missing = backup.entries.filter(e=>!seen.has(e.id));
  const fresh = [], deleted = [];
  for (const e of missing) (Object.hasOwn(snapshot.tombstones || {},e.id) ? deleted : fresh).push(e);
  const existing = backup.entries.length - missing.length;
  const changed = backup.entries.filter(e=>seen.has(e.id) &&
    JSON.stringify(cleanEntry(seen.get(e.id))) !== JSON.stringify(e)).length;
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

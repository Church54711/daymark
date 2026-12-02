const maxCents = 100_000_000_000_000;
const moneyKeys = ['startingCents','monthlyIncomeCents','monthlyExpenseCents','cutCents','retirementCents','contributionCents','matchCents'];
const validDate = date => {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) return false;
  const time = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === date;
};
const bounded = (v, low, high) => Number.isSafeInteger(v) && v >= low && v <= high;
const validString = (v, length) => typeof v === 'string' && [...v].length <= length;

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
  let endpoint;
  try { endpoint = new URL(url); } catch { throw Error('Enter the HTTPS address shown on your computer.'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw Error('Use the HTTPS address shown on your computer, including its port.');
  }
  const pin = typeof fingerprint === 'string' ? fingerprint.trim().replaceAll(':','').toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(pin)) throw Error('The computer fingerprint must contain all 64 hexadecimal characters.');
  const cleanCode = typeof code === 'string' ? code.trim() : '';
  if (!/^[A-Za-z0-9]{8}$/.test(cleanCode)) throw Error('The pairing code must contain eight letters or numbers.');
  return {url:endpoint.origin, fingerprint:pin, code:cleanCode};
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
  return {...Object.fromEntries(moneyKeys.map(k=>[k,plan[k]])), cutFrequency:plan.cutFrequency,
    annualRate:plan.annualRate, years:plan.years, accountType:plan.accountType ?? '401k', savingsStartDate:plan.savingsStartDate ?? ''};
}

export function makeBackup(snapshot, createdAt = new Date()) {
  return {format:'daymark-ledger', version:1, createdAt:createdAt.toISOString(),
    entries:snapshot.entries.map(cleanEntry), plan:cleanPlan(snapshot.plan)};
}

export function readBackup(json) {
  let data;
  try { data = JSON.parse(json); } catch { throw Error('This file does not contain valid JSON.'); }
  if (data?.format !== 'daymark-ledger' || data.version !== 1 || !Array.isArray(data.entries)) {
    throw Error('Choose a version 1 Daymark ledger backup (.json).');
  }
  const entries = data.entries.map(cleanEntry);
  if (new Set(entries.map(e=>e.id)).size !== entries.length) throw Error('Two transactions in this backup have the same ID.');
  return {entries, plan:cleanPlan(data.plan)};
}

export function previewBackup(backup, snapshot) {
  const seen = new Map(snapshot.entries.map(e=>[e.id,e]));
  const fresh = backup.entries.filter(e=>!seen.has(e.id));
  const existing = backup.entries.length - fresh.length;
  const changed = backup.entries.filter(e=>seen.has(e.id) &&
    JSON.stringify(cleanEntry(seen.get(e.id))) !== JSON.stringify(e)).length;
  return {fresh,existing,changed,planDiffers:JSON.stringify(cleanPlan(snapshot.plan)) !== JSON.stringify(backup.plan)};
}

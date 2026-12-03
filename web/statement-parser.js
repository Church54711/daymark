// Statement formats are decoded locally. The original file and account identifiers
// never become ledger notes. IDs survive retries and interrupted imports.
const MAX_ROWS = 10000;
const cleanHeader = value => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const aliases = {
  date: ['transaction date', 'trans date', 'date', 'posted date', 'posting date', 'post date', 'booking date'],
  label: ['description', 'transaction description', 'payee', 'merchant', 'name', 'details', 'memo', 'narrative', 'transaction details'],
  amount: ['amount', 'transaction amount', 'amount usd', 'signed amount'],
  debit: ['debit', 'debits', 'withdrawal', 'withdrawals', 'money out', 'charge', 'charges', 'debit amount'],
  credit: ['credit', 'credits', 'deposit', 'deposits', 'money in', 'payment', 'payments', 'credit amount'],
  type: ['debit credit', 'credit debit', 'transaction type', 'type', 'dr cr', 'cr dr']
};
const matchColumn = (name, headers) => {
  for (const alias of aliases[name]) {
    const index = headers.indexOf(alias);
    if (index !== -1) return index;
  }
  return -1;
};

export function readDelimited(text, delimiter) {
  const rows = [];
  let row = [], field = '', quoted = false, escapedEnd = false;
  const finishField = () => { row.push(field.trim()); field = ''; escapedEnd = false; };
  const finishRow = () => {
    finishField();
    if (row.some(Boolean)) rows.push(row);
    row = [];
    if (rows.length > MAX_ROWS + 40) throw new Error('Split this statement into files of 10,000 rows or fewer.');
  };
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; escapedEnd = true; }
    } else if (ch === delimiter) finishField();
    else if (ch === '\n') finishRow();
    else if (ch === '"' && !field.trim() && !escapedEnd) { field = ''; quoted = true; }
    else if (escapedEnd && ch.trim()) throw new Error('A quoted field has unexpected text after its closing quote.');
    else field += ch;
  }
  if (quoted) throw new Error('A quoted field is missing its closing quote.');
  if (row.length || field) finishRow();
  return rows;
}

function inspectHeader(row) {
  const headers = row.map(cleanHeader);
  const mapping = Object.fromEntries(Object.keys(aliases).map(key => [key, matchColumn(key, headers)]));
  const score = Number(mapping.date >= 0) + Number(mapping.label >= 0) +
    Number(mapping.amount >= 0 || mapping.debit >= 0 || mapping.credit >= 0);
  return { mapping, score };
}

export function parseCSV(text) {
  let best, failure;
  for (const delimiter of [',', '\t', ';']) {
    try {
      const rows = readDelimited(text, delimiter);
      for (const [index, headers] of rows.slice(0, 35).entries()) {
        if (headers.length < 2) continue;
        const {mapping, score:headerScore} = inspectHeader(headers);
        const score = headers.some(cell=>parseDate(cell) || parseDate(cell,'dmy')) ? 0 : headerScore;
        // Prefer named transaction headers. With an unfamiliar header, the
        // first delimited row is the starting point for manual mapping.
        if (!best || score > best.score) best = {headers, mapping, score, rows, index};
        if (score === 3) break;
      }
    } catch (err) { failure ??= err; }
  }
  if (!best) throw failure || new Error('No table was found. Export a CSV with a header and transaction rows.');
  let first = best.index + 1;
  // Some banks export data without any header, including date, amount,
  // check number, and description. Keep the first purchase in the preview.
  if (best.score === 0) {
    const firstRow = best.rows[best.index];
    const dateCol = firstRow.findIndex(cell => parseDate(cell) || parseDate(cell,'dmy'));
    if (dateCol >= 0) {
      first = best.index;
      const numeric = firstRow.map((cell,i)=>i!==dateCol && parseMoney(cell)!==null ? i : -1).filter(i=>i>=0);
      // Ambiguous numeric columns must be explicitly chosen rather than
      // pulling a check number or balance into the amount field.
      best.mapping.amount = numeric.length === 1 ? numeric[0] : -1;
      best.mapping.date = dateCol;
      best.mapping.label = firstRow.reduce((chosen,cell,i)=>i!==dateCol && /[a-z]/i.test(cell) &&
        (chosen<0 || cell.length>firstRow[chosen].length) ? i : chosen,-1);
      best.headers = firstRow.map((cell,i)=>'Column '+(i+1)+(cell ? ' · '+cell.slice(0,45) : ''));
    }
  }
  if (best.rows.length <= first) throw new Error('The statement has headers but no transactions.');
  const rows = best.rows.slice(first), offsets = rows.map((_, i) => first + 1 + i);
  const dates = rows.map(row=>row[best.mapping.date]).filter(Boolean);
  const likelyDMY = dates.some(v=>parseDate(v,'dmy') && !parseDate(v,'mdy')) && !dates.some(v=>parseDate(v,'mdy') && !parseDate(v,'dmy'));
  const split = best.mapping.debit >= 0 || best.mapping.credit >= 0;
  return {format:'csv', hasHeader:first !== best.index, headers:best.headers, rows, offsets,
    mapping:{...best.mapping, mode:split ? 'split' : 'signed', positive:'income', dateOrder:likelyDMY ? 'dmy' : 'mdy'}};
}

export function parseMoney(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return null;
  const parens = /^\(.*\)$/.test(value);
  if (parens) value = value.slice(1, -1).trim();
  const marker = /\s*(CR|DR)$/i.exec(value);
  if (marker) value = value.slice(0, marker.index).trim();
  // Restrict grouping and fractions so a malformed decimal cannot quietly
  // turn 12.345 or a decimal-comma amount into a different dollar amount.
  const m = /^([+-]?)\s*\$?\s*([+-]?)((?:\d{1,3}(?:,\d{3})+|\d+))(?:\.(\d{1,2}))?([+-]?)$/.exec(value);
  if (!m) return null;
  const signs = [m[1], m[2], m[5]].filter(Boolean);
  if (signs.length > 1 || (parens && signs.includes('+'))) return null;
  const negative = parens || signs.includes('-') || marker?.[1].toUpperCase() === 'DR';
  if (marker?.[1].toUpperCase() === 'CR' && negative) return null;
  const cents = Number(m[3].replaceAll(',', '')) * 100 + Number((m[4] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}

export function parseDate(raw, order = 'mdy', yearHint) {
  const text = String(raw ?? '').trim();
  let year, month, day;
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T]\d{2}:\d{2}.*)?$/.exec(text);
  if (m) [,year,month,day] = m;
  else {
    m = /^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2}|\d{4}))?$/.exec(text);
    if (!m) return '';
    [, month, day, year] = m;
    if (order === 'dmy') [month,day] = [day,month];
    if (!year) year = yearHint;
  }
  if (!year) return '';
  if (String(year).length === 2) year = Number(year) >= 70 ? 1900 + Number(year) : 2000 + Number(year);
  year = Number(year); month = Number(month); day = Number(day);
  if (year < 1900 || year > 2199) return '';
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ?
    d.toISOString().slice(0,10) : '';
}

function identifyType(value) {
  const type = cleanHeader(String(value ?? ''));
  if (['debit','dr','d','withdrawal','charge','sale','purchase','expense','check','fee'].includes(type)) return 'expense';
  if (['credit','cr','c','deposit','income','return','refund'].includes(type)) return 'income';
  return '';
}

const transferTypes = new Set([
  'xfer','transfer','bank transfer','internal transfer','account transfer','funds transfer','balance transfer',
  'transfer in','transfer out','transfer incoming','transfer outgoing','incoming transfer','outgoing transfer',
  'credit card payment','payment transfer','payment to credit card'
]);
function transferType(value) {
  return transferTypes.has(cleanHeader(String(value ?? '')));
}
const transferText = /\b(transfer (?:to|from)|credit card payment|payment thank you|payment received thank you)\b/i;

export function suggestCategory(label, kind) {
  if (kind === 'income') return 'income';
  const groups = [
    ['coffee', /\b(coffee|cafe|caf[eé]|starbucks|dunkin|milk tea|bubble tea|boba)\b/i],
    ['groceries', /\b(grocery|groceries|market|supermarket|aldi|trader joe|whole foods|kroger|safeway)\b/i],
    ['transport', /\b(uber(?! eats)|lyft|metro|transit|parking|fuel|gas station|shell|chevron)\b/i],
    ['housing', /\b(rent|mortgage)\b/i],
    ['bills', /\b(electric|utility|utilities|internet|wireless|water bill)\b/i],
    ['health', /\b(pharmacy|medical|clinic|dental|cvs|walgreens)\b/i],
    ['dining', /\b(restaurant|grill|pizza|barbecue|sushi|diner|takeout|doordash|uber eats)\b/i],
    ['travel', /\b(hotel|airline|airlines|airbnb)\b/i],
    ['fun', /\b(cinema|theater|netflix|spotify|concert)\b/i],
    ['shopping', /\b(amazon|target|retail|clothing)\b/i]
  ];
  return groups.find(([,re]) => re.test(label))?.[0] || 'other';
}

function tableAmount(row, mapping) {
  if (mapping.mode === 'split') {
    const dr = String(row[mapping.debit] ?? '').trim(), cr = String(row[mapping.credit] ?? '').trim();
    const debit = dr ? parseMoney(dr) : 0, credit = cr ? parseMoney(cr) : 0;
    if (debit === null || credit === null || (debit && credit)) return null;
    return credit ? Math.abs(credit) : -Math.abs(debit);
  }
  const amount = parseMoney(row[mapping.amount]);
  if (amount === null) return null;
  const type = mapping.type < 0 ? '' : identifyType(row[mapping.type]);
  if (type) return type === 'income' ? Math.abs(amount) : -Math.abs(amount);
  return mapping.positive === 'expense' ? -amount : amount;
}

export function mappingError(m) {
  if (m.date < 0 || m.label < 0) return 'Choose the date and description columns.';
  const fields = [m.date, m.label];
  if (m.mode === 'split') {
    if (m.debit < 0 && m.credit < 0) return 'Choose at least one money-out or money-in column.';
    fields.push(...[m.debit, m.credit].filter(x => x >= 0));
  } else {
    if (m.amount < 0) return 'Choose the amount column.';
    fields.push(m.amount);
  }
  if (m.type >= 0) fields.push(m.type);
  return new Set(fields).size < fields.length ? 'Choose a different column for each field.' : '';
}

export function mapTable(table, mapping = table.mapping) {
  const reason = mappingError(mapping);
  if (reason) throw new Error(reason);
  const records = [], rejected = [];
  const headers = table.headers.map(cleanHeader);
  const column = names=>headers.findIndex(name=>names.includes(name));
  const categoryColumn = column(['category','bank category','transaction category']);
  const transactionIdColumn = column(['fitid','transaction id','transaction identifier','reference id','reference number','transaction reference']);
  const accountColumn = column(['account id','account identifier','account number','account no','acct id','acctid','acct number','account']);
  const institutionColumn = column(['institution id','institution','bank id','routing number','bank name']);
  table.rows.forEach((row, index) => {
    const line = table.offsets[index], label = String(row[mapping.label] || '').trim();
    const date = parseDate(row[mapping.date], mapping.dateOrder, mapping.yearHint);
    const amount = tableAmount(row, mapping);
    const error = !date ? 'Unrecognized date' : !label ? 'Missing description' :
      amount === null ? 'Check the amount columns' : !amount ? 'Zero amount' : '';
    if (error) { rejected.push({line,reason:error,example:row.join(' · ').slice(0,120)}); return; }
    const kind = amount > 0 ? 'income' : 'expense';
    const transfer = transferType(row[mapping.type]) || transferType(row[categoryColumn]);
    const account = identifier(row[accountColumn]), reference = identifier(row[transactionIdColumn]);
    // Generic account labels and masked numbers can be shared by unrelated
    // accounts. Keep those rows individually reviewable through their fingerprint.
    const scoped = table.hasHeader && account && reference &&
      !/^(?:(?:my |personal |business )?(?:checking|savings|credit card|debit card|current)(?: account)?|[x*• -]+\d{1,4}|\d{1,4})$/i.test(account);
    const sourceKey = scoped ? 'csv:' + JSON.stringify([row[institutionColumn] || '',account,reference]) : 'row:' + line;
    records.push({line,sourceKey,date,label,kind,amountCents:Math.abs(amount),category:suggestCategory(label,kind),transfer});
  });
  return {records,rejected};
}

function identifier(value) {
  const text = String(value ?? '').trim();
  return !text || /^(?:0+|n\/?a|none|null|unknown|[-*•]+)$/i.test(text) ? '' : text;
}

function decodeEntities(text) {
  return text.replace(/&(amp|lt|gt|apos|quot|#\d+|#x[\da-f]+);/gi, (match, name) => {
    const named = {amp:'&',lt:'<',gt:'>',apos:"'",quot:'"'};
    if (Object.hasOwn(named,name.toLowerCase())) return named[name.toLowerCase()];
    const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2),16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}
function tag(text, name) {
  const pattern = new RegExp('<(?:[\\w-]+:)?' + name + '(?:\\s[^>]*)?>\\s*([^<]*)', 'i');
  return decodeEntities(pattern.exec(text)?.[1]?.trim() || '');
}

export function parseOFX(text) {
  const records = [], rejected = [];
  let transactionCount = 0;
  const reports = [...text.matchAll(/<(?:[\w-]+:)?(STMTRS|CCSTMTRS)(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?\1\s*>/gi)].map(m=>m[2]);
  if (!reports.length) reports.push(text);
  const org = tag(text, 'FID') || tag(text, 'ORG');
  for (const report of reports) {
    const currency = tag(report,'CURDEF');
    if (currency && currency.toUpperCase() !== 'USD') throw new Error('This statement uses ' + currency + '. Daymark currently tracks US dollars.');
    const account = [org,tag(report,'BANKID'),tag(report,'ACCTID')];
    for (const item of report.matchAll(/<(?:[\w-]+:)?STMTTRN(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?STMTTRN\s*>/gi)) {
      const line = ++transactionCount;
      if (line > MAX_ROWS) throw new Error('Split this statement into files of 10,000 transactions or fewer.');
      const block = item[1], rawDate = tag(block,'DTPOSTED').slice(0,8);
      const date = parseDate(rawDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'));
      const amount = parseMoney(tag(block,'TRNAMT')), label = tag(block,'NAME') || tag(block,'MEMO');
      if (!date || !amount || !label || tag(block,'CORRECTACTION')) {
        rejected.push({line,reason:tag(block,'CORRECTACTION') ? 'Bank correction requires manual review' : 'Missing date, description, or amount',example:label}); continue;
      }
      const kind = amount > 0 ? 'income' : 'expense', fitid = identifier(tag(block,'FITID'));
      const transfer = transferType(tag(block,'TRNTYPE')) || transferText.test(tag(block,'MEMO')) ||
        /<(?:[\w-]+:)?(?:BANKACCTTO|CCACCTTO)(?:\s|>)/i.test(block);
      records.push({line,sourceKey:fitid && account[2] ? 'ofx:' + JSON.stringify([...account,fitid]) : 'row:' + line,
        date,label,amountCents:Math.abs(amount),kind,category:suggestCategory(label,kind),transfer});
    }
  }
  if (!transactionCount) throw new Error('No bank or credit card transactions were found in this OFX file.');
  return {records,rejected};
}

export function decodeStatement(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
  catch { return new TextDecoder('windows-1252').decode(bytes); }
}

// Conservative PDF support. A line with two money fields might include a
// running balance, so never guess which number represents the transaction.
export function pdfTable(pageLines) {
  const rows = [], offsets = [], rejected = [];
  let needsYear = false;
  for (const {text,line} of pageLines) {
    const found = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)(?:\s+)(.+)$/.exec(text.trim());
    if (!found) continue;
    const [,date,rest] = found;
    if (/\b(?:beginning|opening|ending|closing|available|previous|new|running|daily)\s+balance\b/i.test(rest)) {
      rejected.push({line,reason:'Balance line',example:text}); continue;
    }
    const money = [...rest.matchAll(/(?:^|\s)(\(?[+-]?\$?[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\)?[+-]?(?:\s*(?:CR|DR)\b)?)(?=\s|$)/gi)];
    const last = money[0];
    if (money.length !== 1 || rest.slice(last.index + last[0].length).trim()) {
      rejected.push({line,reason:'Amount or running balance needs manual review',example:text}); continue;
    }
    const label = rest.slice(0,last.index).replace(/^\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\s+/, '').trim();
    if (!label) { rejected.push({line,reason:'Missing description',example:text}); continue; }
    const rawAmount = last[1];
    const explicit = /\bCR$/i.test(rawAmount) || /CR$/i.test(rawAmount) || /^\+/.test(rawAmount) ? 'credit' :
      /DR$/i.test(rawAmount) || /[-(]/.test(rawAmount) ? 'debit' : '';
    rows.push([date,label,rawAmount,explicit]); offsets.push(line);
    if (/^\d{1,2}[/-]\d{1,2}$/.test(date)) needsYear = true;
  }
  return {format:'pdf',headers:['Date','Description','Amount','Direction'],rows,offsets,needsYear,rejected,
    mapping:{date:0,label:1,amount:2,type:3,mode:'signed',positive:'expense',dateOrder:'mdy',debit:-1,credit:-1}};
}

export async function readPDF(bytes) {
  const pdfjs = await import('./vendor/pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  const task = pdfjs.getDocument({data:bytes,disableFontFace:true,useSystemFonts:false,isEvalSupported:false,
    useWorkerFetch:false,useWasm:false,enableXfa:false,verbosity:0});
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 120) throw new Error('Use a PDF with 120 pages or fewer, or export a CSV.');
    const lines = [];
    for (let page = 1; page <= pdf.numPages; page++) {
      const itemPage = await pdf.getPage(page);
      const content = await itemPage.getTextContent();
      const items = content.items.filter(item => item.str?.trim());
      items.sort((a,b)=>b.transform[5] - a.transform[5]);
      const bands = [];
      for (const item of items) {
        const last = bands.at(-1), y = item.transform[5];
        if (last && Math.abs(last.y - y) <= 2.5) last.items.push(item);
        else bands.push({y,items:[item]});
      }
      for (const band of bands) {
        const text = band.items.sort((a,b)=>a.transform[4]-b.transform[4]).map(x=>x.str.trim()).join(' ');
        lines.push({text,line:'p.' + page + ' · ' + (lines.length + 1)});
      }
      itemPage.cleanup();
    }
    return pdfTable(lines);
  } finally { await task.destroy(); }
}

export async function digest(value) {
  const encoded = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',encoded));
  return Array.from(hash, byte=>byte.toString(16).padStart(2,'0')).join('');
}

// Only a digest of the ordered headers and these numeric/enum choices are
// stored. Headerless files include example transactions in the column captions.
export async function layoutSignature(table) {
  if (table.format !== 'csv' || !table.hasHeader) return null;
  return digest(JSON.stringify(table.headers.map(h=>h.normalize('NFKC').trim().toLowerCase())));
}
export function copyMapping(mapping, columnCount) {
  if (!mapping || typeof mapping !== 'object') return null;
  const copy = {};
  for (const key of Object.keys(aliases)) {
    const col = mapping[key];
    if (!Number.isInteger(col) || col < -1 || col >= columnCount) return null;
    copy[key] = col;
  }
  if (!['split','signed'].includes(mapping.mode) || !['expense','income'].includes(mapping.positive) ||
      !['mdy','dmy'].includes(mapping.dateOrder)) return null;
  Object.assign(copy,{mode:mapping.mode,positive:mapping.positive,dateOrder:mapping.dateOrder});
  return mappingError(copy) ? null : copy;
}

export function bulkSelectable(row) {
  return !row.already && !row.possible && !row.transfer && !row.removed && !row.blocked &&
    !row.possibleRemoval && !row.ambiguousId && !row.removalReviewChanged && !row.missingRemovalVersion;
}

const merchantKey = label => label.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export function categoryHistory(entries) {
  const byMerchant = new Map();
  for (const entry of entries) {
    if (entry.kind !== 'expense' || !entry.category || entry.category === 'income') continue;
    const merchant = merchantKey(entry.label);
    if (!merchant) continue;
    if (!byMerchant.has(merchant)) byMerchant.set(merchant,new Map());
    const counts = byMerchant.get(merchant);
    counts.set(entry.category,(counts.get(entry.category) || 0)+1);
  }
  const hints = new Map();
  for (const [merchant,counts] of byMerchant) {
    const ranked = [...counts].sort((a,b)=>b[1]-a[1]);
    if (ranked.length === 1 || ranked[0][1] > ranked[1][1]) hints.set(merchant,ranked[0][0]);
  }
  return (label,kind)=>kind === 'expense' ? hints.get(merchantKey(label)) : undefined;
}

// This exact normalization is shared with the Windows host. Keep the original
// fingerprint when a merchant, date, or amount is corrected during review.
export async function statementMatch({date,kind,amountCents,label}) {
  const normalized = label.replace(/[A-Z]/g,c=>c.toLowerCase())
    .replace(/[\x09-\x0d\x20]+/g,' ').replace(/^ | $/g,'');
  return digest([date,kind,String(amountCents),normalized].join('\n'));
}
const storedMatch = row=>/^[a-f0-9]{64}$/.test(row.statementMatch) ? row.statementMatch : statementMatch(row);
const importId = async source=>'imp-' + (await digest(source)).slice(0,40);

export async function deletionMatches({deletedImportMatches={},pendingDeletedEntries=[],undoRestorableIds={}} = {}) {
  const matches = Object.assign(Object.create(null),deletedImportMatches);
  await Promise.all(pendingDeletedEntries.map(async entry=>{
    if (!Object.hasOwn(matches,entry.id)) matches[entry.id] = await storedMatch(entry);
  }));
  for (const id of Object.keys(undoRestorableIds)) delete matches[id];
  return matches;
}

// A token covers the entire set of known manual deletions for one original
// statement fingerprint. The Windows host uses the same sorted ASCII bytes.
export async function deletionApprovalTokens(matches,versions={}) {
  const groups = new Map(), incomplete = new Set();
  for (const [id,match] of Object.entries(matches)) {
    if (!/^[a-f0-9]{64}$/.test(match)) continue;
    const version = versions[id];
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || !Number.isSafeInteger(version) || version < 1) {
      incomplete.add(match);
      continue;
    }
    if (!groups.has(match)) groups.set(match,[]);
    groups.get(match).push(id+':'+version);
  }
  for (const match of incomplete) groups.delete(match);
  return new Map(await Promise.all([...groups].map(async ([match,pairs])=>
    [match,await digest(pairs.sort().join('\n'))])));
}

export async function captureDeletionReview(state) {
  const manualDeletionVersions = Object.freeze({...state.tombstones});
  const manualDeletionMatches = Object.freeze(await deletionMatches(state));
  const approvalTokens = await deletionApprovalTokens(manualDeletionMatches,manualDeletionVersions);
  return {manualDeletionMatches,manualDeletionVersions,approvalTokens};
}

function increment(counts, key) { counts.set(key,(counts.get(key) || 0)+1); }
function claim(counts, key) {
  const count = counts.get(key) || 0;
  if (!count) return false;
  counts.set(key,count-1);
  return true;
}
export async function prepareImport(records, entries, fileDigest, state = {}) {
  const history = state.history || categoryHistory(entries);
  const deletedMatches = state.manualDeletionMatches || await deletionMatches(state);
  const tokens = state.approvalTokens || await deletionApprovalTokens(deletedMatches,state.manualDeletionVersions || state.tombstones);
  const deletionSignatures = new Set(Object.values(deletedMatches));
  const removedIds = new Set([...(state.manuallyDeletedIds || []),...Object.keys(deletedMatches)]);
  const undoIds = new Set(Object.keys(state.undoRestorableIds || {})), conflicts = new Set(state.blockedEntryIds || []);
  const live = new Map(await Promise.all(entries.map(async entry=>[entry.id,await storedMatch(entry)])));
  const knownIds = new Set([...live.keys(),...removedIds,...conflicts,...undoIds]);
  const sourceCounts = new Map(), assignedBankIds = new Set();
  const prepared = await Promise.all(records.map(async raw=>{
    const byBank = raw.sourceKey.startsWith('ofx:') || raw.sourceKey.startsWith('csv:');
    if (byBank) increment(sourceCounts,raw.sourceKey);
    const [fileId,bankId,match] = await Promise.all([
      importId(fileDigest + ':row:' + raw.line),byBank ? importId(raw.sourceKey) : null,statementMatch(raw)
    ]);
    return {raw,fileId,bankId,match};
  }));

  const candidates = prepared.map(({raw,fileId,bankId,match})=>{
    // Existing exact-file identities include rows created by earlier Daymark
    // versions. Reuse them for duplicates, deliberate removals, and undo.
    let id = fileId, ambiguousId = false;
    if (bankId && !knownIds.has(fileId)) {
      const repeated = sourceCounts.get(raw.sourceKey)>1;
      const prior = live.get(bankId) || deletedMatches[bankId];
      const changed = prior && prior!==match;
      const matchesKnown = prior===match && !assignedBankIds.has(bankId);
      if (!changed && (!repeated || matchesKnown)) {
        id=bankId; assignedBankIds.add(id);
      } else {
        // Reused bank references must not hide a second purchase or overwrite
        // the first. Keep each conflicting line available for individual review.
        ambiguousId=true;
      }
    }
    return {...raw,id,statementMatch:match,ambiguousId};
  });

  // Reserve every exact match first, independent of source row order. Each
  // remaining deleted or live transaction can explain at most one candidate.
  const exact = new Set(candidates.map(row=>row.id));
  const deletedCounts = new Map(), liveCounts = new Map();
  for (const [id,match] of Object.entries(deletedMatches)) if (!exact.has(id)) increment(deletedCounts,match);
  for (const [id,match] of live) if (!exact.has(id)) increment(liveCounts,match);
  return candidates.map(candidate=>{
    const {id,statementMatch:match,ambiguousId} = candidate;
    const already=live.has(id), removed=removedIds.has(id), blocked=conflicts.has(id);
    const softMatch = !already && !removed && !blocked && !undoIds.has(id);
    const possibleRemoval = softMatch && claim(deletedCounts,match);
    const possible = softMatch && !possibleRemoval && claim(liveCounts,match);
    const transfer = candidate.transfer || transferText.test(candidate.label);
    const categoryHint = history(candidate.label,candidate.kind);
    const missingRemovalVersion = deletionSignatures.has(match) && !tokens.has(match);
    const flags = {already,possible,possibleRemoval,ambiguousId,transfer,removed,blocked,missingRemovalVersion};
    return {...candidate,category:categoryHint || candidate.category,categoryHint,...flags,
      previewDeletionToken:tokens.get(match) || '',selected:bulkSelectable(flags)};
  });
}

// Preserve form edits when another device changes the ledger during review.
// A replacement ID or different deletion set needs a fresh row-level choice.
export function retainReviewedRow(row,prior) {
  if (!prior || row.already || row.removed || row.blocked) return;
  for (const key of ['label','date','kind','amountCents','category']) row[key]=prior[key];
  row.removalReviewChanged = !!prior.removalReviewChanged || row.id!==prior.id ||
    row.previewDeletionToken!==prior.previewDeletionToken || row.missingRemovalVersion!==prior.missingRemovalVersion;
  row.selected = prior.selected && !row.missingRemovalVersion && !row.removalReviewChanged && !row.possibleRemoval &&
    (!row.possible || prior.possible) && (!row.ambiguousId || prior.ambiguousId);
}

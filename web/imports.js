import { bulkSelectable, captureDeletionReview, categoryHistory, copyMapping, decodeStatement, digest, layoutSignature, mapTable,
  mappingError, parseCSV, parseDate, parseMoney, parseOFX, prepareImport, readPDF, retainReviewedRow, suggestCategory } from './statement-parser.js';
import { cat, expenseCategoryKeys, expenseCategoryName } from './ledger-ui.js';

const layoutsKey = 'daymark.import.column-layouts.v1';
const money = new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
const fmt = cents => money.format(cents / 100);
const displayDate = date => new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric'}).format(new Date(date + 'T12:00:00'));
const plural = (n,unit) => n + ' ' + unit + (n === 1 ? '' : 's');
const PER_PAGE = 12;
const el = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
};
function button(label,fn,primary = false) {
  const btn = el('button',primary ? 'imp-btn imp-primary' : 'imp-btn', label);
  btn.type = 'button'; btn.addEventListener('click',fn); return btn;
}
function select(options, value, change) {
  const box = el('select');
  for (const [v,text] of options) { const opt = el('option','',text); opt.value = String(v); box.append(opt); }
  box.value = String(value);
  if (change) box.addEventListener('change',()=>change(box.value));
  return box;
}
function field(title, input) {
  const label = el('label','imp-field');
  label.append(el('span','',title),input);
  return label;
}
function info(text, warning = false) {
  return el('p',warning ? 'imp-note imp-warning' : 'imp-note',text);
}
function layouts() {
  try {
    const saved = JSON.parse(localStorage.getItem(layoutsKey) || '[]');
    return Array.isArray(saved) ? saved : [];
  } catch { return []; }
}
function saveLayout(current) {
  if (!current.signature) return true;
  try {
    const list = layouts().filter(x=>x?.signature !== current.signature).slice(-23);
    if (current.remember) list.push({signature:current.signature,mapping:copyMapping(current.table.mapping,current.table.headers.length)});
    if (list.length) localStorage.setItem(layoutsKey,JSON.stringify(list));
    else localStorage.removeItem(layoutsKey);
    return true;
  } catch { return false; }
}
export function receiptStatus(receipt, state) {
  const parts = [];
  const needsPair = state.platform === 'android' && !state.paired;
  const pending = needsPair ? 'queued until you pair with Windows' :
    state.status === 'offline' ? 'queued until Windows reconnects' : 'awaiting sync';
  if (receipt.undoRequested) {
    if (receipt.undone) parts.push(plural(receipt.undone,'transaction')+' removed');
    if (receipt.undoQueued) parts.push(plural(receipt.undoQueued,'removal')+' '+pending);
    if (receipt.skipped) parts.push(plural(receipt.skipped,'transaction')+' skipped after later changes');
  } else {
    if (receipt.saved) parts.push(plural(receipt.saved,'transaction')+(state.status==='sample' ? ' added to the sample ledger' : ' saved to Windows'));
    if (receipt.queued) parts.push(plural(receipt.queued,'transaction')+' saved on this device, '+pending);
    if (receipt.skipped) parts.push(plural(receipt.skipped,'transaction')+' outside this undo receipt');
  }
  if (receipt.conflicts) parts.push(plural(receipt.conflicts,'sync conflict')+' to review in Connections');
  return parts.join(' · ') || (receipt.undoRequested ? 'Undo complete' : 'Saved on this device');
}
function icon(name) {
  const shapes = {
    import:'<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M12 18v-6m-3 3 3-3 3 3"/>',
    edit:'<path d="m15 5 4 4m-14 10 4-1L20 7a2.8 2.8 0 0 0-4-4L5 14z"/>',
    check:'<path d="m5 12 4 4L19 6"/>'
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('fill','none'); svg.setAttribute('stroke','currentColor');
  svg.setAttribute('stroke-width','1.7'); svg.setAttribute('stroke-linecap','round'); svg.setAttribute('stroke-linejoin','round');
  svg.setAttribute('aria-hidden','true'); svg.innerHTML = shapes[name];
  return svg;
}

export async function openImport({client,onDone,openDialog,closeDialog,receiptOnly=false}) {
  const panel = el('div','statement-import');
  const message = el('div','imp-live');
  message.setAttribute('role','status');
  let current, page = 0, busy = false, stage = 'choose';
  let rows = [], rejected = [], categories = [], merchantHint, receiptArea, successReceiptID;
  let deletionReview;
  openDialog(receiptOnly ? 'Import receipt' : 'Import a statement', panel, {wide:!receiptOnly});
  const unsubscribe = client.subscribe(state=>{ if (receiptArea) renderReceipt(state); });
  panel.closest('dialog')?.addEventListener('close',unsubscribe,{once:true});
  start();

  function start() {
    if (!receiptOnly) {choose();return;}
    reset('receipt');
    if (!client.snapshot().lastImport) panel.append(info('No import has been recorded on this device.'));
    showReceipt();
    panel.append(message,actions(button('Done',closeDialog,true)));
  }

  function reset(contentStage) {
    if (stage !== contentStage) panel.closest('dialog')?.scrollTo({top:0});
    stage = contentStage;
    receiptArea = null;
    message.textContent = '';
    panel.replaceChildren();
  }
  function showMessage(text) { message.textContent = text; }
  function heading(title,caption) {
    const wrap = el('div','imp-intro');
    wrap.append(el('h3','',title));
    if (caption) wrap.append(el('p','',caption));
    return wrap;
  }
  function actions(...buttons) { const wrap = el('div','imp-actions'); wrap.append(...buttons); return wrap; }
  function choose() {
    reset('choose');
    const input = el('input','imp-file');
    input.type = 'file'; input.accept = '.csv,.tsv,.ofx,.qfx,.pdf,text/csv,text/tab-separated-values,application/pdf,application/x-ofx,application/x-qfx';
    input.id = 'statement-file';
    input.addEventListener('change',()=> { if (input.files[0]) load(input.files[0]); });
    const drop = el('div','imp-drop');
    const badge = el('div','imp-file-icon'); badge.append(icon('import'));
    const pick = button('Choose statement',()=>input.click(), true);
    drop.append(badge,el('h3','','Choose a file from your bank'),el('p','','CSV, TSV, OFX, QFX, or a text-based PDF'),pick,input);
    for (const type of ['dragover','dragleave','drop']) drop.addEventListener(type,ev=>{
      ev.preventDefault(); drop.classList.toggle('imp-dragging',type === 'dragover');
      if (type === 'drop' && ev.dataTransfer.files[0]) load(ev.dataTransfer.files[0]);
    });
    panel.append(drop,info('Your device reads the file. You choose which transactions to add to your ledger.'),message);
    showReceipt();
  }
  function showReceipt() {
    receiptArea = el('section','imp-receipt');
    panel.append(receiptArea);
    renderReceipt(client.snapshot());
  }
  function renderReceipt(state) {
    const r = state.lastImport, area = receiptArea;
    if (!area) return;
    area.hidden = !r || (stage === 'complete' && successReceiptID !== r.id);
    if (area.hidden) return;
    const hadFocus = area.contains(document.activeElement);
    const label = el('div','imp-receipt-copy');
    if (stage === 'choose' || stage === 'receipt') {
      label.append(el('strong','','Last import on this device'),el('span','',r.name+' · '+plural(r.count,'transaction')));
    }
    label.append(el('small','',receiptStatus(r,state)));
    area.replaceChildren(label);
    if (!r.undoRequested && r.count && typeof client.undoLastImport === 'function') {
      const undo=button('Undo last import',()=>confirmUndo(r));
      area.append(undo);
      if (hadFocus) undo.focus({preventScroll:true});
    }
  }
  function confirmUndo(receipt) {
    if (busy) return;
    reset('confirm-undo');
    panel.append(heading('Undo last import?',receipt.name));
    const count = receipt.eligible;
    panel.append(info(count ?
      'Remove up to '+plural(count,'unchanged transaction')+' from this import. Daymark keeps later edits and transactions already in your ledger.' :
      'All imported transactions have changed or been removed. Daymark will keep those changes.'));
    const confirm=button('Undo import',async()=>{
      if (busy) return;
      busy=true;
      panel.querySelectorAll('button').forEach(b=>b.disabled=true);
      try {
        await client.undoLastImport(receipt.id);
        if (panel.isConnected) {
          start();
          const state = client.snapshot();
          if (!state.lastImport) showMessage('Undo recorded on this device.');
          else panel.querySelector('.imp-receipt')?.scrollIntoView({block:'nearest'});
        }
      } catch (err) { start(); showMessage(err.message || 'Undo could not be saved. Try again.'); }
      finally { busy=false; }
    },true);
    panel.append(message,actions(button('Keep transactions',start),confirm));
    confirm.focus();
  }
  async function load(file) {
    if (busy) return;
    busy = true;
    panel.querySelectorAll('button').forEach(b=>b.disabled = true);
    showMessage('Reading ' + file.name + '…');
    try {
      if (!file.size) throw new Error('This file is empty.');
      if (file.size > 12 * 1024 * 1024) throw new Error('Choose a statement under 12 MB or export a shorter date range.');
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fileDigest = await digest(bytes);
      const start = new TextDecoder().decode(bytes.slice(0,100));
      current = {name:file.name,fileDigest};
      if (/^%PDF-/.test(start) || /\.pdf$/i.test(file.name)) {
        try { current.table = await readPDF(bytes); }
        catch (err) {
          if (err?.name === 'PasswordException') throw new Error('This PDF is password-protected. Export an unlocked copy or a CSV.');
          throw new Error('This PDF could not be read. Try a CSV, OFX, or unlocked text-based PDF.');
        }
        if (!current.table.rows.length) throw new Error('No dated transaction lines with a single amount were found. For a scanned statement or a table with running balances, choose a CSV or OFX export.');
      } else {
        const text = decodeStatement(bytes);
        if (/<(?:[\w-]+:)?OFX[\s>]/i.test(text) || /\.(ofx|qfx)$/i.test(file.name)) current.direct = parseOFX(text);
        else if (/\.(csv|tsv|txt)$/i.test(file.name) || /text\/(csv|tab-separated-values)/i.test(file.type)) current.table = parseCSV(text);
        else throw new Error('Choose a CSV, TSV, OFX, QFX, or PDF statement.');
      }
      if (!panel.isConnected) return;
      if (current.table && client.snapshot().status !== 'sample') {
        current.signature = await layoutSignature(current.table);
        if (current.signature) {
          const known = layouts().find(x=>x?.signature === current.signature);
          const saved = copyMapping(known?.mapping,current.table.headers.length);
          if (saved) { current.table.mapping=saved; current.remember=true; }
        }
      }
      if (current.direct) await prepare(); else mapping();
    } catch (err) { choose(); showMessage(err.message || 'This file could not be read.'); }
    finally { busy = false; }
  }
  function mapping() {
    reset('mapping');
    const table = current.table, m = table.mapping, isPDF = table.format === 'pdf';
    panel.append(heading(isPDF ? 'Check the PDF layout' : 'Match your columns',current.name));
    const form = el('div','imp-grid'), sample = el('div','imp-sample');
    const columnOptions = [[-1,'Choose a column'],...table.headers.map((h,i)=>[i,h || ('Column ' + (i + 1))])];
    const optional = [[-1,'None'],...columnOptions.slice(1)];
    const addColumn = (title,key,options = columnOptions) => form.append(field(title, select(options,m[key],v=>{m[key] = Number(v); updateSample();})));
    const modeOpts = [['signed','One amount column'],['split','Separate money out / in']];
    const directionOpts = [['income','Money in (income)'],['expense','Money out (expense)']];
    const dateOpts = [['mdy','Month / day / year'],['dmy','Day / month / year']];
    if (!isPDF) {
      addColumn('Date', 'date'); addColumn('Description', 'label');
      form.append(field('Amount format', select(modeOpts, m.mode, v=>{m.mode=v; mapping();})));
      if (m.mode === 'split') { addColumn('Money out (debit)','debit',optional); addColumn('Money in (credit)','credit',optional); }
      else addColumn('Amount','amount');
      addColumn('Transaction type (optional)','type',optional);
    }
    if (m.mode === 'signed') form.append(field(isPDF ? 'Unsigned amounts mean' : 'Positive amounts mean',select(directionOpts,m.positive,v=>{m.positive=v;updateSample();})));
    form.append(field('Date order',select(dateOpts,m.dateOrder,v=>{m.dateOrder=v;updateSample();})));
    if (table.needsYear) {
      const year = el('input'); year.type='number'; year.min='1900'; year.max='2199'; year.placeholder = 'e.g. 2026';
      year.value = m.yearHint || ''; year.addEventListener('input',()=>{m.yearHint=year.value; updateSample();});
      form.append(field('Year for dates without a year', year));
    }
    const preview = button('Review transactions', async()=>{
      if (busy) return;
      busy=true; preview.disabled=true; showMessage('Preparing transactions…');
      try { await prepare(); }
      catch (err) { showMessage(err.message); preview.disabled=false; }
      finally { busy=false; }
    },true);
    panel.append(form);
    if (current.signature) {
      const option = el('label','imp-check-label imp-remember');
      const checkbox = el('input'); checkbox.type='checkbox'; checkbox.checked=!!current.remember;
      checkbox.addEventListener('change',()=>{current.remember=checkbox.checked;});
      option.append(checkbox,el('span','','Remember these columns on this device')); panel.append(option);
    }
    panel.append(sample,message);
    if (isPDF) panel.append(info('Check the dates, amounts, and direction against your statement. PDF layouts vary, and some lines may be omitted. A CSV or OFX export is more reliable.'));
    panel.append(actions(button('Choose another file',choose),preview));
    function updateSample() {
      let error = mappingError(m);
      if (!error && table.needsYear && !/^(?:19|20|21)\d{2}$/.test(m.yearHint || '')) error = 'Enter the statement year to read dates without a year.';
      const result = error ? null : mapTable(table,m);
      const example = result?.records[0];
      preview.disabled = Boolean(error || !example);
      sample.replaceChildren(el('strong','','First transaction'));
      if (example) sample.append(el('span','',displayDate(example.date) + ' · ' + example.label + ' · ' +
        (example.kind === 'income' ? '+' : '−') + fmt(example.amountCents)));
      else sample.append(el('span','',error || 'No rows match this mapping. Check the columns and date order.'));
    }
    updateSample();
  }
  async function prepare({preserveEdits=false} = {}) {
    const result = current.direct || mapTable(current.table);
    rejected = [...(current.table?.rejected || []),...result.rejected];
    const state = client.snapshot(), {entries,plan} = state;
    merchantHint = categoryHistory(entries);
    const previousRows = preserveEdits ? new Map(rows.map(row=>[row.line,row])) : null;
    deletionReview = await captureDeletionReview(state);
    rows = await prepareImport(result.records,entries,current.fileDigest,{...state,history:merchantHint,...deletionReview});
    if (previousRows) for (const row of rows) retainReviewedRow(row,previousRows.get(row.line));
    categories = [...expenseCategoryKeys([...entries,...rows],plan),'income'].map(key=>[key,cat(key)[0]]);
    page = 0;
    if (panel.isConnected) {
      review();
      if (!saveLayout(current)) showMessage('Column preferences could not be saved on this device. You can still add these transactions.');
    }
  }
  function review() {
    reset('review');
    panel.append(heading('Review transactions',current.name));
    const list = el('div','imp-list');
    const summary = el('div','imp-summary');
    const toggle = el('input'); toggle.type='checkbox'; toggle.id='imp-all';
    const label = el('label','imp-check-label'); label.htmlFor='imp-all'; label.append(toggle,el('span','','Select all unflagged'));
    const totals = el('span','imp-totals');
    summary.append(label,totals);
    const go = button('Add transactions',save,true);
    const back = button(current.table ? 'Back to columns' : 'Choose another file',()=>current.table ? mapping() : choose());
    const available = rows.filter(x=>!x.removed && !x.blocked);
    const exactCount = available.filter(x=>x.already).length;
    if (exactCount) panel.append(info(plural(exactCount,'transaction') + ' already in your ledger.'));
    const reviewable = available.filter(x=>!x.already && !x.missingRemovalVersion);
    const possibleCount = reviewable.filter(x=>x.possible).length;
    const transferCount = reviewable.filter(x=>!x.possible && x.transfer).length;
    if (possibleCount || transferCount) {
      const reasons=[];
      if (possibleCount) reasons.push(plural(possibleCount,'possible duplicate'));
      if (transferCount) reasons.push(plural(transferCount,'possible transfer'));
      panel.append(info('Review '+reasons.join(' and ')+' individually.'));
    }
    const keptOut = rows.length - available.length;
    if (keptOut) panel.append(info(plural(keptOut,'transaction')+' excluded due to a prior removal or sync conflict.'));
    if (reviewable.some(x=>x.possibleRemoval)) panel.append(info('Some rows resemble transactions you removed. Select one individually if it is a separate purchase.'));
    if (reviewable.some(x=>x.ambiguousId)) panel.append(info('Some transactions share a bank reference. Check those rows individually against your statement.'));
    if (current.table?.format === 'pdf') panel.append(info('PDF preview includes recognized transaction lines only. Compare this list with your statement.'));
    panel.append(summary,list);
    const pages = Math.max(1,Math.ceil(rows.length/PER_PAGE));
    const first = page * PER_PAGE, end = Math.min(first + PER_PAGE,rows.length);
    for (const row of rows.slice(first,end)) renderRow(row,list,updateSummary);
    if (!rows.length) list.append(info('No transactions are ready to add.'));
    if (pages > 1) {
      const pager = el('div','imp-pager'), prev = button('Previous',()=>{page--;review();}), next = button('Next',()=>{page++;review();});
      prev.disabled = !page; next.disabled = page >= pages - 1;
      pager.append(prev,el('span','',String(first + 1) + '–' + end + ' of ' + rows.length),next); panel.append(pager);
    }
    if (rejected.length) {
      const detail = el('details','imp-rejected');
      detail.append(el('summary','',plural(rejected.length,'line') + ' skipped'));
      const notes = el('ul');
      for (const item of rejected.slice(0,40)) notes.append(el('li','','Row ' + item.line + ' · ' + item.reason + (item.example ? ' — ' + item.example : '')));
      if (rejected.length > 40) notes.append(el('li','',plural(rejected.length-40,'more line') + ' skipped.'));
      detail.append(notes); panel.append(detail);
    }
    toggle.addEventListener('change',()=>{
      for (const row of rows) if (bulkSelectable(row)) row.selected=toggle.checked;
      review();
    });
    panel.append(message,actions(back,go));
    function updateSummary() {
      const selected = rows.filter(x=>x.selected), eligible = rows.filter(bulkSelectable);
      const eligibleSelected = eligible.filter(x=>x.selected).length;
      const outgoing = selected.reduce((a,row)=>a+(row.kind === 'expense' ? row.amountCents : 0),0);
      const incoming = selected.reduce((a,row)=>a+(row.kind === 'income' ? row.amountCents : 0),0);
      totals.textContent = fmt(outgoing) + ' out · ' + fmt(incoming) + ' in';
      toggle.disabled = !eligible.length;
      toggle.checked = eligible.length > 0 && eligibleSelected === eligible.length;
      toggle.indeterminate = eligibleSelected > 0 && !toggle.checked;
      go.textContent = 'Add ' + plural(selected.length,'transaction'); go.disabled = !selected.length;
    }
    updateSummary();
  }
  function renderRow(row,list,refresh) {
    const wrap = el('div','imp-row'), main = el('div','imp-row-main'), summary = el('div','imp-row-copy');
    const locked = row.already || row.removed || row.blocked || row.missingRemovalVersion;
    const checked = el('input'); checked.type = 'checkbox'; checked.checked = row.selected; checked.disabled = locked;
    checked.setAttribute('aria-label','Select ' + row.label);
    const title = el('strong','',row.label), detail = el('span','');
    const amount = el('span','imp-amount');
    const edit = button('',()=>{ editor.hidden = !editor.hidden; edit.setAttribute('aria-expanded',String(!editor.hidden)); if (!editor.hidden) editor.querySelector('input').focus(); });
    edit.className = 'imp-edit'; edit.setAttribute('aria-label','Edit ' + row.label); edit.title = 'Edit transaction';
    edit.setAttribute('aria-expanded','false'); edit.append(icon('edit'));
    summary.append(title,detail);
    main.append(checked,summary,amount);
    if (!locked) main.append(edit);
    summary.addEventListener('click',()=>{ if (!locked) edit.click(); });
    const editor = el('div','imp-editor'); editor.hidden = true;
    function rowUpdate() {
      title.textContent = row.label; detail.textContent = displayDate(row.date) + ' · ' + cat(row.category)[0];
      if (row.blocked) detail.textContent += ' · Sync conflict';
      else if (row.removed) detail.textContent += ' · Previously removed';
      else if (row.already) detail.textContent += ' · Already added';
      else if (row.missingRemovalVersion) detail.textContent += ' · Sync to verify prior removal';
      else if (row.possibleRemoval) detail.textContent += ' · May match a removed transaction';
      else if (row.removalReviewChanged) detail.textContent += ' · Prior removal changed. Review individually.';
      else if (row.ambiguousId) detail.textContent += ' · Reused bank reference';
      else if (row.possible) detail.textContent += ' · Possible duplicate';
      else if (row.transfer) detail.textContent += ' · Possible transfer';
      amount.textContent = (row.kind === 'income' ? '+' : '−') + fmt(row.amountCents);
      amount.classList.toggle('imp-positive',row.kind === 'income');
      wrap.classList.toggle('imp-skipped', !row.selected);
      checked.setAttribute('aria-label','Select ' + row.label);
      edit.setAttribute('aria-label','Edit ' + row.label);
    }
    checked.addEventListener('change',()=>{row.selected=checked.checked; rowUpdate(); refresh();});
    if (!locked) {
      const label = el('input'); label.type='text'; label.maxLength=180; label.value=row.label;
      const date = el('input'); date.type='date'; date.value=row.date;
      const amt = el('input'); amt.type='text'; amt.inputMode='decimal'; amt.value=(row.amountCents/100).toFixed(2);
      const kind = select([['expense','Expense'],['income','Income']],row.kind);
      const category = select([...categories,['','Create category…']],row.category);
      const custom = el('input'); custom.type='text'; custom.maxLength=80; custom.placeholder='e.g. Art supplies';
      const customField = field('New category name',custom);
      function syncCategories() {
        for (const opt of category.options) {
          opt.hidden = (opt.value === 'income') !== (kind.value === 'income');
          opt.disabled = opt.hidden;
        }
        category.disabled = kind.value === 'income';
        customField.hidden = category.value !== '' || category.disabled;
      }
      category.addEventListener('change',()=>{syncCategories(); if (!customField.hidden) custom.focus();});
      const hint = el('small','imp-category-hint');
      function updateHint() {
        const prior = merchantHint(label.value,kind.value);
        hint.textContent = prior ? 'Previously filed under '+cat(prior)[0]+'.' : '';
      }
      kind.addEventListener('change',()=>{category.value = merchantHint(label.value,kind.value) || suggestCategory(label.value,kind.value); syncCategories(); updateHint();});
      label.addEventListener('input',updateHint);
      updateHint();
      syncCategories();
      const errors = el('div','imp-editor-message'); errors.setAttribute('role','alert');
      const commit = button('Apply edits',()=>{
        const val = parseMoney(amt.value);
        if (!label.value.trim() || !parseDate(date.value) || val === null || val <= 0) {errors.textContent = 'Enter a description, a valid date, and an amount greater than zero.';return;}
        let categoryKey = category.value;
        if (!customField.hidden) {
          categoryKey = expenseCategoryName(custom.value,categories.map(([id])=>id));
          if (!categoryKey) {
            errors.textContent='Choose another expense category name, up to 80 characters.'; custom.focus();return;
          }
          if (!categories.some(([id])=>id===categoryKey)) {
            categories.push([categoryKey,categoryKey]);
            for (const menu of panel.querySelectorAll('select[aria-label="Category"]')) {
              const option=el('option','',categoryKey);option.value=categoryKey;
              option.disabled=option.hidden=menu.disabled;
              menu.insertBefore(option,menu.lastElementChild);
            }
          }
          category.value=categoryKey; syncCategories();
        }
        Object.assign(row,{label:label.value.trim(),date:date.value,amountCents:val,kind:kind.value,category:categoryKey});
        errors.textContent=''; editor.hidden=true; edit.setAttribute('aria-expanded','false'); rowUpdate(); refresh(); edit.focus();
      });
      const categoryField=field('Category',category);
      category.setAttribute('aria-label','Category');
      categoryField.append(hint);
      editor.append(field('Description',label),field('Date',date),field('Amount ($)',amt),field('Type',kind),categoryField,customField,commit,errors);
    }
    rowUpdate(); wrap.append(main,editor); list.append(wrap);
  }
  async function save() {
    if (busy || stage !== 'review') return;
    // Do not discard half-edited fields by committing while an editor is open.
    const openEditor = [...panel.querySelectorAll('.imp-editor')].find(editor=>!editor.hidden);
    if (openEditor) { showMessage('Apply your edits or close the open transaction before adding the selection.'); openEditor.scrollIntoView({block:'nearest'}); return; }
    busy=true;
    const selected=rows.filter(row=>row.selected);
    panel.querySelectorAll('button,input,select').forEach(x=>x.disabled=true);
    try {
      const invalid = selected.find(row=>[...row.label].length>180 || row.amountCents>100_000_000_000_000);
      if (invalid) {
        page = Math.floor(rows.indexOf(invalid)/PER_PAGE);
        throw new Error('Edit or deselect “' + invalid.label.slice(0,45) + '”. Descriptions support 180 characters and amounts up to $1 trillion.');
      }
      showMessage('Adding ' + plural(selected.length,'transaction') + '…');
      const entries = selected.map(({id,date,label,amountCents,kind,category,statementMatch})=>
        ({id,date,label,amountCents,kind,category,statementMatch,note:''}));
      const latest = await captureDeletionReview(client.snapshot());
      const knownMatches = new Set(Object.values(latest.manualDeletionMatches));
      if (selected.some(row=>row.previewDeletionToken!==(latest.approvalTokens.get(row.statementMatch) || '') ||
          (knownMatches.has(row.statementMatch) && !latest.approvalTokens.has(row.statementMatch)))) {
        await prepare({preserveEdits:true}); showMessage('A prior removal changed during review. Check the updated selection.'); return;
      }
      const {manualDeletionMatches,manualDeletionVersions} = deletionReview;
      const saved = await client.importEntries(entries,{name:current.name,manualDeletionMatches,manualDeletionVersions});
      successReceiptID = saved ? client.snapshot().lastImport?.id : null;
      if (panel.isConnected) {
        reset('complete');
        const well = el('div','imp-done'), badge = el('div','imp-file-icon'); badge.append(icon('check'));
        well.append(badge,heading(plural(saved,'transaction') + ' added',current.name),button('Done',()=>{closeDialog();},true));
        if (saved < entries.length) well.append(info(plural(entries.length-saved,'selection')+' skipped because the ledger changed during review.'));
        panel.append(well);
        showReceipt();
      }
      onDone?.(saved);
    } catch (err) {
      if (panel.isConnected && err.code==='IMPORT_DELETIONS_CHANGED') {
        try { await client.refreshCache?.(); await prepare({preserveEdits:true}); }
        catch { review(); }
        showMessage('A prior removal changed during review. Check the updated selection.');
      } else if (panel.isConnected) {review();showMessage(err.message || 'The save failed. Retry to add the selection.');}
    } finally { busy=false; }
  }
}

import { openImport } from './imports.js';
import { cat, expenseCategoryKeys, expenseCategoryName } from './ledger-ui.js';
import { categoryHistory, captureDeletionReview, statementMatch, suggestCategory } from './statement-parser.js';

const money = new Intl.NumberFormat('en-US', {style:'currency',currency:'USD'});
const shortDate = new Intl.DateTimeFormat('en-US', {month:'short', day:'numeric', year:'numeric'});
const element = (name, cls, text) => {
  const node = document.createElement(name);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const copy = text => element('p','cx-description',text);
const wrap = (cls, ...children) => { const node = element('div',cls); node.append(...children); return node; };
const field = (title,input) => { const node=element('label','cx-field'); node.append(title,input); return node; };
const input = type => { const node=element('input','cx-input'); node.type=type; node.autocomplete='off'; return node; };
const localDay = date => [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
const signature = e => [e.date,e.kind,e.amountCents].join('|');
export async function reviewPlaidRows(rows, entries, state = {}) {
  const {manuallyDeletedIds = [],blockedEntryIds = [],undoRestorableIds = {}} = state;
  const observed=state.approvalTokens ? state : await captureDeletionReview(state);
  const {manualDeletionMatches:manualMatches,approvalTokens}=observed;
  const signatures=new Set(Object.values(manualMatches));
  const exactIDs=new Set(rows.map(row=>row.id));
  const remaining=new Map();
  // An exact-ID tombstone already explains that candidate and cannot explain
  // another identical purchase. Reserve those identities before matching.
  for(const [id,hash] of Object.entries(manualMatches)){
    if(!exactIDs.has(id)) remaining.set(hash,(remaining.get(hash)||0)+1);
  }
  const hashes=await Promise.all(rows.map(row=>statementMatch(row)));
  const savedById = new Map(entries.map(e=>[e.id,e]));
  const byId = new Set(savedById.keys()), byValue = new Map();
  const previousCategory = categoryHistory(entries);
  const deleted = new Set([...manuallyDeletedIds,...Object.keys(manualMatches)]), conflicts = new Set(blockedEntryIds);
  for (const entry of entries) {
    const key = signature(entry);
    if (!byValue.has(key)) byValue.set(key,entry.label);
  }
  return rows.map((source,i)=>{
    const existingEntry = savedById.get(source.id);
    const prior = previousCategory(source.label,source.kind);
    const supplied = source.category && source.category !== 'other' ? source.category : suggestCategory(source.label,source.kind);
    const category = source.kind === 'income' ? 'income' : existingEntry?.category || prior || supplied;
    const hash=hashes[i];
    const entry = {...source,category,statementMatch:hash};
    const existing = byId.has(entry.id), match = byValue.get(signature(entry));
    const removed = deleted.has(entry.id), blocked = conflicts.has(entry.id);
    const incomplete=signatures.has(hash) && !approvalTokens.has(hash);
    const locked = existing || removed || blocked || incomplete;
    const available=remaining.get(hash) || 0;
    const possibleRemoval=!locked && !Object.hasOwn(undoRestorableIds,entry.id) && available>0;
    if(possibleRemoval) remaining.set(hash,available-1);
    byId.add(entry.id);
    return { entry, categoryText:cat(category)[0], existing, match, removed, blocked, locked, possibleRemoval,incomplete,
      selected: !locked && !possibleRemoval && !entry.transfer && !entry.reviewCredit && !match };
  });
}

export async function capturePlaidReview(source,state) {
  const observed=await captureDeletionReview(state);
  const rows=await reviewPlaidRows(source,state.entries,{...state,...observed});
  return {rows,...observed};
}

export async function refreshPlaidReview(client, source, previous) {
  // Another window can update IndexedDB before its broadcast reaches this
  // window. Read that durable state before displaying replacement approvals.
  await client.refreshCache?.();
  const state=client.snapshot();
  const current=await capturePlaidReview(source,state);
  if(previous){
    const priorRows=new Map(previous.rows.map(row=>[row.entry.id,row]));
    for(const row of current.rows){
      const old=priorRows.get(row.entry.id);
      const hash=row.entry.statementMatch;
      if(!old || row.locked || old.entry.statementMatch!==hash){
        row.selected=false;
        continue;
      }
      row.categoryText=old.categoryText;
      row.removalChanged=(previous.approvalTokens.get(hash)||'')!==(current.approvalTokens.get(hash)||'') ||
        row.incomplete!==old.incomplete;
      const newWarning=(row.possibleRemoval&&!old.possibleRemoval) ||
        (row.match && row.match!==old.match) || (row.entry.transfer&&!old.entry.transfer) ||
        (row.entry.reviewCredit&&!old.entry.reviewCredit);
      row.selected=old.selected && !old.locked && !row.removalChanged && !newWarning;
    }
  }
  return {review:current, choices:expenseCategoryKeys(state.entries,state.plan)};
}

export async function submitPlaidSelection(client,review,choices,name) {
  const chosen=plaidImportSelection(review.rows,choices);
  if(!chosen.length) return 0;
  const selected=new Set(chosen.map(row=>row.statementMatch));
  await client.refreshCache?.();
  const latest=await captureDeletionReview(client.snapshot());
  const currentSignatures=new Set(Object.values(latest.manualDeletionMatches));
  for(const hash of selected){
    if((currentSignatures.has(hash) && !latest.approvalTokens.has(hash)) ||
        (latest.approvalTokens.get(hash)||'')!==(review.approvalTokens.get(hash)||'')){
      const error=new Error('A matching deletion changed. Review these transactions again.');
      error.code='IMPORT_DELETIONS_CHANGED';
      throw error;
    }
  }
  // Bind only the rows actually submitted to the exact IDs and versions the
  // user saw. The client repeats this check in its durable write transaction.
  const manualDeletionMatches=Object.create(null),manualDeletionVersions=Object.create(null);
  for(const [id,hash] of Object.entries(review.manualDeletionMatches)){
    if(selected.has(hash)){
      manualDeletionMatches[id]=hash;
      manualDeletionVersions[id]=review.manualDeletionVersions[id];
    }
  }
  return client.importEntries(chosen,{name,manualDeletionMatches,manualDeletionVersions});
}

export function plaidImportSelection(rows, choices) {
  const categoryKeys = [...choices];
  return rows.filter(row => row.selected && !row.locked).map(row => {
    if (row.entry.kind === 'income') return {...row.entry,category:'income'};
    const category = expenseCategoryName(row.categoryText,categoryKeys);
    if (!category) throw Error('Choose an expense category of up to 80 characters for '+row.entry.label+'.');
    if (!categoryKeys.includes(category)) categoryKeys.push(category);
    return {...row.entry,category};
  });
}

export function mountPlaid(container,{client,notify,openDialog,closeDialog}) {
  let active = true, config;
  const endpoint = (method,path,body) => client.request(method,'/api/plaid/'+path,body);
  const card = element('section','cx-card plaid-card');
  const title = element('h2','','Bank connection');
  const badge = element('span','cx-icon','');
  badge.setAttribute('aria-hidden','true');
  badge.innerHTML='<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-5 9 5M4 10h16M6 12v6m6-6v6m6-6v6M3 20h18"/></svg>';
  const body = wrap('plaid-body');
  card.append(wrap('cx-section-head',badge,title),body); container.append(card);
  const panel = (...items) => wrap('cx-panel',...items);
  const actions = (...items) => wrap('cx-actions',...items);
  function error(target,message) {
    let out = target.querySelector(':scope > .plaid-error');
    if (!out) { out=element('p','cx-error plaid-error'); out.setAttribute('role','alert'); target.append(out); }
    out.textContent=message;
  }
  function button(label,action,cls='') {
    const b=element('button','cx-btn '+cls,label); b.type='button';
    b.onclick=async()=>{
      const container=b.closest('.cx-panel, .plaid-body') || b.parentElement;
      container.querySelector(':scope > .plaid-error')?.remove();
      b.disabled=true; b.setAttribute('aria-busy','true');
      try { await action(); }
      catch(err){ if(active && container.isConnected) error(container,err.message || 'Please try again.'); }
      finally{b.disabled=false;b.removeAttribute('aria-busy');}
    };
    return b;
  }
  function show(title,dialog,options) { if (active) openDialog(title,dialog,options); }
  async function refresh() {
    const next=await endpoint('GET','config');
    if (!active) return;
    config=next; paint();
  }
  function paint() {
    body.replaceChildren();
    if (!config.configured) {
      body.append(copy('Optionally connect a US institution with Plaid to review and import posted transactions.'),
        actions(button('Set up Plaid',settings)));
      return;
    }
    const mode=config.environment==='sandbox'?'Sandbox · Test accounts':'Production · Real accounts';
    const status=element('p','plaid-mode',mode);
    if(config.connected){
      body.append(copy('Connected to '+config.institution+'. Choose the dates and transactions you want to import.'),status,
        actions(button('Review bank transactions',dateRange,'cx-primary'),button('App credentials',settings),button('Disconnect',disconnect,'cx-danger-link')));
    }else if(config.linkPending){
      body.append(copy('Return here after finishing the bank sign-in with Plaid.'),status,
        actions(button('Check connection',finish,'cx-primary'),button('Open sign-in',begin),button('Cancel sign-in',cancelLink,'cx-subtle')));
    }else{
      body.append(copy('Use Plaid’s secure sign-in to choose the accounts to share.'),status,
        actions(button('Connect an institution',begin,'cx-primary'),button('App credentials',settings)));
    }
  }
  function settings() {
    const mode=element('select','cx-input');
    for (const [val,name] of [['sandbox','Sandbox · test accounts'],['production','Production · real institutions']]){const opt=element('option','',name);opt.value=val;mode.append(opt);}
    mode.value=config.environment; mode.disabled=config.connected || config.linkPending;
    const id=input('password'), secret=input('password'); id.autocomplete=secret.autocomplete='new-password';
    const msg=copy('Enter the app credentials from your Plaid developer dashboard. Windows protects them for this account. Production requires Plaid approval for Transactions.');
    const save=button('Save credentials',async()=>{
      if (!id.value.trim() || !secret.value.trim()) throw Error('Enter both Plaid app credentials.');
      await endpoint('PUT','config',{environment:mode.value,clientID:id.value.trim(),secret:secret.value.trim()});
      id.value=secret.value=''; if (!active || !save.isConnected) return;
      await refresh(); if (active && save.isConnected) { closeDialog(); notify?.('Plaid settings saved.'); }
    },'cx-primary');
    const remove=button('Remove saved credentials',async()=>{
      await endpoint('DELETE','config'); await refresh(); if (active && remove.isConnected) closeDialog();
    },'cx-danger-link');
    const dashboard=element('a','plaid-link','Open Plaid developer dashboard');
    dashboard.href='https://dashboard.plaid.com/';dashboard.rel='noopener noreferrer';dashboard.target='_blank';
    const buttons=actions(save); if (config.configured && !config.connected && !config.linkPending) buttons.append(remove);
    show('Plaid app credentials',panel(msg,field('Environment',mode),field('Client ID',id),field('Secret',secret),dashboard,buttons));
  }
  async function begin() {
    const result=await endpoint('POST','link/start',{});
    const url=new URL(result.url);
    if(url.origin!=='https://secure.plaid.com'||!url.pathname.startsWith('/hl/'))throw Error('Plaid returned an invalid sign-in address.');
    await refresh(); if(!active) return;
    const link=element('a','cx-btn cx-primary plaid-linkbutton','Open Plaid sign-in ↗');
    link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';
    show('Connect your institution',panel(copy('Sign in on Plaid’s secure site, choose your accounts, then return here to finish.'),
      actions(link,button('I finished sign-in',finish))));
  }
  async function finish() {
    await endpoint('POST','link/finish',{}); await refresh(); if (!active) return;
    closeDialog(); notify?.('Institution connected.');
  }
  function cancelLink() {
    show('Cancel this sign-in?',panel(copy('The current sign-in will be discarded. You can start a new session when you’re ready.'),
      actions(button('Keep sign-in',closeDialog),button('Cancel sign-in',async()=>{
        await endpoint('POST','link/cancel',{});await refresh();if(active)closeDialog();
      },'cx-danger'))));
  }
  function disconnect() {
    show('Disconnect '+config.institution+'?',panel(copy('Daymark will revoke this connection with Plaid. Transactions already imported stay in your ledger.'),
      actions(button('Keep connected',closeDialog),button('Disconnect institution',async()=>{
        await endpoint('POST','disconnect',{});await refresh();if(active){closeDialog();notify?.('Bank connection removed.');}
      },'cx-danger'))));
  }
  function dateRange() {
    const from=input('date'), to=input('date'), today=new Date(), monthStart=new Date(today.getFullYear(),today.getMonth(),1);
    from.value=localDay(monthStart); to.value=localDay(today);
    const rangeButton=button('Preview transactions',async()=>{
      if (!from.value || !to.value || from.value>to.value) throw Error('Choose a start date on or before the end date.');
      const period={start:from.value,end:to.value};
      const data=await endpoint('POST','transactions',period);
      if(dialogActive(rangeButton)) await review(data,period.start,period.end,rangeButton);
    },'cx-primary');
    show('Review bank transactions',panel(copy('Choose a period to fetch posted US-dollar transactions from '+config.institution+'.'),
      wrap('plaid-dates',field('From',from),field('Through',to)),actions(rangeButton)));
  }
  function dialogActive(control) {return active && control.isConnected && control.closest('dialog')?.open;}
  async function review(data, from, through, trigger, previous) {
    const {review:captured,choices}=await refreshPlaidReview(client,data.rows,previous);
    if(!dialogActive(trigger))return;
    const {rows}=captured, perPage=15;
    const datalist=element('datalist');
    datalist.id='plaid-categories-'+crypto.randomUUID();
    for(const key of choices) datalist.append(new Option(cat(key)[0]));
    let page=0;
    const summary=copy(''),list=wrap('plaid-list'), nav=actions(), amount=element('p','plaid-count');
    const commit=button('Import selected',async()=>{
      const invalid=rows.findIndex(row => row.selected && !row.locked && row.entry.kind==='expense' && !expenseCategoryName(row.categoryText,choices));
      if(invalid!==-1){
        page=Math.floor(invalid/perPage);redraw();
        const category=list.querySelector('[data-row-index="'+invalid+'"] input[list]');
        category?.focus();category?.reportValidity();return;
      }
      const chosenCount=rows.filter(row=>row.selected&&!row.locked).length;
      if(!chosenCount)return;
      const name = 'Plaid · '+config.institution+' · '+from+' to '+through;
      let added;
      try {added=await submitPlaidSelection(client,captured,choices,name);}
      catch(err){
        if(err.code!=='IMPORT_DELETIONS_CHANGED')throw err;
        if(dialogActive(commit))await review(data,from,through,commit,captured);
        return;
      }
      if (dialogActive(commit)) {
        closeDialog();
        const skipped=chosenCount-added;
        notify?.('Imported '+added+' bank transaction'+(added===1?'':'s')+'.'+
          (skipped ? ' '+skipped+' skipped because the ledger changed during review.' : ''));
      }
    },'cx-primary');
    const checkCount=()=>{const n=rows.filter(r=>r.selected&&!r.locked).length;amount.textContent=n+' selected';commit.disabled=!n;};
    function redraw() {
      list.replaceChildren(); nav.replaceChildren();
      if(rows.length){
        const header=wrap('plaid-review-head',
          element('span','plaid-heading-merchant','Transaction'),
          element('span','plaid-heading-category','Category'),
          element('span','plaid-heading-amount','Amount'));
        header.setAttribute('aria-hidden','true');list.append(header);
      }
      for (const [i,row] of rows.slice(page*perPage,(page+1)*perPage).entries()) {
        const e=row.entry,b=element('input');b.type='checkbox';b.checked=row.selected;b.disabled=row.locked;b.setAttribute('aria-label','Import '+e.label);
        b.onchange=()=>{row.selected=b.checked;checkCount();};
        const note=row.blocked?'Sync conflict':row.removed?'Previously removed':row.existing?'Already in ledger':
          row.incomplete?'Waiting for deletion details to sync':
          row.possibleRemoval?'Matches a previously removed transaction':
          row.removalChanged?'Removal changed · review again':
          row.match?'Possible match · '+row.match:row.entry.transfer?(e.kind==='income'?'Possible transfer · imports as income':'Possible transfer or card payment'):row.entry.reviewCredit?'Review credit · imports as income':'';
        const label=element('strong','',e.label);const details=element('span','plaid-detail',shortDate.format(new Date(e.date+'T12:00:00'))+(note?' · '+note:''));
        b.id=datalist.id+'-row-'+i;
        const description=element('label','plaid-row-label');
        description.htmlFor=b.id;description.append(label,details);
        const value=element('span','plaid-value',(e.kind==='income'?'+':'−')+money.format(e.amountCents/100));
        const line=wrap('plaid-row',b,description,value);
        line.dataset.rowIndex=page*perPage+i;
        const categoryLabel=element('span','plaid-category-label','Category');
        if(row.locked || e.kind==='income'){
          line.append(wrap('plaid-category',categoryLabel,element('span','plaid-category-static',cat(e.category)[0])));
        } else {
          const picker=input('text');picker.classList.add('plaid-category-input');
          picker.setAttribute('list',datalist.id);
          picker.setAttribute('aria-label','Category for '+e.label);
          picker.value=row.categoryText;
          picker.onfocus=()=>picker.select();
          const validate=()=>{picker.setCustomValidity(expenseCategoryName(picker.value,choices)?'':'Choose or enter an expense category of up to 80 characters.');};
          picker.oninput=()=>{row.categoryText=picker.value;validate();};
          validate();line.append(wrap('plaid-category',categoryLabel,picker));
        }
        list.append(line);
      }
      if(rows.length>perPage){
        if(page)nav.append(button('Previous',()=>{page--;redraw();}));
        nav.append(element('span','plaid-count','Page '+(page+1)+' of '+Math.ceil(rows.length/perPage)));
        if((page+1)*perPage<rows.length)nav.append(button('Next',()=>{page++;redraw();}));
      }
      checkCount();
    }
    summary.textContent=rows.length ? 'Review categories and choose which transactions to import.' : 'No posted US-dollar transactions in this period.';
    if(rows.some(row=>row.possibleRemoval))summary.textContent+=' Select a removal match only for a separate transaction.';
    if(data.skipped)summary.textContent+=' '+data.skipped+' pending, unsupported, or incomplete '+(data.skipped===1?'entry was':'entries were')+' omitted.';
    redraw();
    const content=panel(summary,datalist,list,nav,actions(amount,commit,button('Close',closeDialog)));
    if(previous){
      const changed=element('p','plaid-review-change','A prior removal changed. Review the unchecked transactions.');
      changed.setAttribute('role','status');content.prepend(changed);
    }
    show('Review '+rows.length+' bank transaction'+(rows.length===1?'':'s'),content,{wide:true});
  }
  const reviewReceipt=button('Review import receipt',()=>openImport({client,openDialog,closeDialog,receiptOnly:true}),'cx-subtle');
  const receiptActions=actions(reviewReceipt);
  card.append(receiptActions);
  const unsubscribe = client.subscribe(state=>{receiptActions.hidden=!state.lastImport;});
  body.append(copy('Checking bank connection…'));
  refresh().catch(err=>{if(active){body.replaceChildren();error(body,err.message);body.append(button('Retry',refresh));}});
  return ()=>{active=false;unsubscribe();};
}

import {backupDue, computerAddress, formerLedgerTitle, importConflictKind, makeBackup, pairingLink, parsePairing, previewBackup, readBackup, recoveryExport, recoveryPreview, removedImportReview, restoreOutcome, transactionCSV} from './connections-data.js';
import {updatesFor} from './app-updates.js';

const icons = {
  devices: '<rect x="2" y="4" width="15" height="12" rx="2"/><path d="M5 20h8m-4-4v4"/><rect x="15" y="10" width="7" height="11" rx="1.5"/>',
  desktop: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M6 21h12m-6-4v4"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/>',
  agent: '<rect x="3" y="6" width="18" height="14" rx="4"/><path d="M12 6V3m-5 9h.01m9.99 0h.01m-8 4h6"/>',
  archive: '<rect x="3" y="3" width="18" height="5" rx="1.5"/><path d="M5 8v12h14V8m-9 4h4"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  refresh: '<path d="M20 8a8.5 8.5 0 0 0-15-2L3 9m0-5v5h5m-4 7a8.5 8.5 0 0 0 15 2l2-3m-5 0h5v5"/>',
  alert: '<path d="m12 3 10 18H2zM12 9v5m0 3v.01"/>',
};
function icon(name) {
  const span = el('span','cx-icon');
  span.setAttribute('aria-hidden','true');
  span.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' + icons[name] + '</svg>';
  return span;
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function group(className, ...children) {
  const node = el('div',className);
  node.append(...children.filter(Boolean));
  return node;
}
const para = text => el('p','cx-description',text);
const actions = (...buttons) => group('cx-actions',...buttons);
function section(title, symbol, description) {
  const node = el('section','cx-card');
  node.append(group('cx-section-head',icon(symbol),el('h2',null,title)),para(description));
  return node;
}
function inlineError(target, message) {
  let error = target.querySelector(':scope > .cx-error');
  if (!error) {
    error = el('p','cx-error');
    error.setAttribute('role','alert');
    target.append(error);
  }
  error.textContent = message;
}
function button(text, handler, style = '') {
  const b = el('button','cx-btn ' + style,text);
  b.type = 'button';
  b.addEventListener('click',async()=>{
    const target = b.closest('.cx-panel, .cx-card, .cx-hero, .cx-section, .cx-reminder') || b.parentElement;
    target?.querySelector(':scope > .cx-error')?.remove();
    b.disabled = true;
    b.setAttribute('aria-busy','true');
    try { await handler(); }
    catch (err) { if (target?.isConnected) inlineError(target,err?.message || 'Please try again.'); }
    finally { b.disabled = false; b.removeAttribute('aria-busy'); }
  });
  return b;
}
function field(text, input) {
  const label = el('label','cx-field');
  label.append(el('span',null,text),input);
  return label;
}
function readout(text) {
  const read = el('textarea','cx-code');
  read.readOnly = true;
  read.spellcheck = false;
  read.value = text;
  return read;
}
function textInput(placeholder='') {
  const input = el('input','cx-input');
  input.type = 'text';
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.spellcheck = false;
  return input;
}
function dateText(raw, withTime = false) {
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString(undefined,withTime ? {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'} : {month:'short',day:'numeric',year:'numeric'});
}
const plural = (count, unit) => count + ' ' + (count===1 ? unit : unit==='entry' ? 'entries' : unit+'s');

const backupMemory = new Map();
const historyKey = id => 'daymark.backup.v1.' + id;
function backupHistory(id) {
  if (!id) return {};
  if (backupMemory.has(id)) return backupMemory.get(id);
  try {
    const text = localStorage.getItem(historyKey(id));
    if (text) return JSON.parse(text) || {};
  } catch { /* Storage can be disabled in a browser profile. */ }
  return {};
}
function updateBackupHistory(id,patch) {
  if (!id) return;
  const next = {...backupHistory(id),...patch};
  try { localStorage.setItem(historyKey(id),JSON.stringify(next)); backupMemory.delete(id); }
  catch { backupMemory.set(id,next); }
  window.dispatchEvent(new CustomEvent('daymark-backup-history',{detail:id}));
}
async function exportLedger(ctx,format='json') {
  const {client,notify,openDialog,closeDialog} = ctx;
  const snapshot = client.snapshot();
  const isBackup = format === 'json';
  const text = isBackup ? JSON.stringify(makeBackup(snapshot),null,2) : transactionCSV(snapshot);
  const filename = 'Daymark-' + (isBackup ? 'backup-' : 'transactions-') + new Date().toISOString().slice(0,10) + '.' + format;
  const mimeType = isBackup ? 'application/json' : 'text/csv';
  const saved = () => {
    if (isBackup) updateBackupHistory(snapshot.workspaceId,{savedAt:new Date().toISOString(),snoozedAt:null});
    notify?.(isBackup ? 'Backup saved.' : 'Transaction CSV saved.');
  };
  if (snapshot.platform === 'android') {
    const result = await client.request('POST','/native/export',{filename,mimeType,text});
    if (!result?.saved) throw Error('Android did not confirm that the file was saved.');
    saved();
    return;
  }
  const blob = new Blob([text],{type:mimeType});
  if (typeof window.showSaveFilePicker === 'function') {
    let handle;
    try {
      handle = await window.showSaveFilePicker({suggestedName:filename,types:[{
        description:isBackup?'Daymark ledger backup':'Transaction CSV',accept:{[mimeType]:['.'+format]},
      }]});
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (err.name !== 'SecurityError') throw err;
    }
    if (handle) {
      const writer = await handle.createWritable();
      try { await writer.write(blob); await writer.close(); }
      catch (error) { await writer.abort().catch(()=>{}); throw error; }
      saved(); return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = el('a'); a.href = url; a.download = filename;
  document.body.append(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30_000);
  if (!isBackup) { notify?.('CSV download started.'); return; }
  // The download API cannot report cancellation or a failed disk write.
  openDialog('Did the backup save?',group('cx-panel',para('Check your downloads for ' + filename + '. Confirm once you can see the saved file.'),
    actions(button('Not yet',closeDialog),button('I saved the backup',()=>{saved();closeDialog();},'cx-primary'))));
}

export function mountBackupReminder(container,ctx) {
  if (ctx.isDemo) {container.hidden=true; container.replaceChildren(); return ()=>{};}
  const strip = el('aside','cx-reminder');
  strip.setAttribute('aria-label','Ledger backup reminder');
  strip.append(icon('archive'));
  const title = el('strong',null,'Keep a backup of your ledger');
  const detail = para('');
  const save = button('Back up now',()=>exportLedger(ctx),'cx-primary');
  const dismiss = button('Remind me in a week',()=>updateBackupHistory(ctx.client.snapshot().workspaceId,{snoozedAt:new Date().toISOString()}),'cx-subtle');
  strip.append(group('cx-reminder-copy',title,detail),actions(save,dismiss));
  container.replaceChildren(strip);
  function paint(state=ctx.client.snapshot()) {
    const history=backupHistory(state.workspaceId);
    container.hidden = !backupDue(state,history);
    detail.textContent=history.savedAt ? 'Last backup on this device was ' + dateText(history.savedAt) + '.' : 'Save a copy of your entries and plan to a file you control.';
  }
  const refresh=()=>paint();
  const unsub=ctx.client.subscribe(paint);
  window.addEventListener('daymark-backup-history',refresh);
  window.addEventListener('storage',refresh);
  paint();
  return ()=>{unsub?.();window.removeEventListener('daymark-backup-history',refresh);window.removeEventListener('storage',refresh);};
}

export function mountConnections(container, {client,notify,openDialog,closeDialog,isDemo=false}) {
  let active = true;
  let devices = [];
  let grant = null;
  let network = null;
  let snapshot = client.snapshot();
  const android = snapshot.platform === 'android';
  const demo = !!(isDemo || snapshot.demo);
  const request = (method,path,body) => client.request(method,path,body);
  const toast = message => { if (active) notify?.(message); };
  const dialog = (title,body) => { if (active) openDialog(title,body); };
  const panel = (...contents) => group('cx-panel',...contents);
  async function copy(text, description = 'Copied') {
    try {
      await navigator.clipboard.writeText(text);
      toast(description);
    } catch {
      const output = readout(text);
      dialog('Copy text',panel(field('Select and copy this text',output)));
      output.focus(); output.select();
    }
  }
  function confirm(title, details, action, onYes, destructive=false) {
    dialog(title,panel(para(details),actions(button('Cancel',closeDialog),button(action,onYes,destructive?'cx-danger':'cx-primary'))));
  }
  const page = el('div','cx-page');
  const heading = el('header','cx-heading');
  heading.append(el('h1',null,'Connections'),para('Manage the devices and tools that can work with your ledger.'));
  const hero = el('section','cx-hero');
  const status = el('span','cx-pill');
  const syncTitle = el('h2');
  const syncBody = para('');
  const syncMeta = el('p','cx-meta');
  const syncBtn = button(android?'Sync now':'Refresh ledger',async()=>{await client.sync();});
  const pairBtn = button(android?'Connect to Windows':'Enable phone sync',()=> {
    if (android) return mobilePair();
    if (network?.running) return windowsPair();
    confirm('Enable phone sync?', 'Daymark will listen for paired phones on your local network while the Windows host is running. Only phones you approve with a one-time pairing code can open your ledger. Turn this off at any time in Windows host options.', 'Enable and pair',async()=>{
      await request('POST','/api/sync/enable',{});
      await loadNetwork();
      await windowsPair();
    });
  },'cx-primary');
  const unlinkBtn = button('Unpair this phone',()=> {
    const count = client.snapshot().pending;
    const pending = count ? ' The phone holds ' + plural(count,'pending change') + ' for this Windows ledger. Reconnect to its original identity to send them.' : '';
    const scope=client.snapshot().workspaceId;
    dialog('Unpair this phone?',panel(para('This phone will stop syncing. Its local copy stays available in Ledger recovery.' + pending),
      actions(button('Export detailed recovery file',()=>saveRecovery(scope)),button('Cancel',closeDialog),button('Unpair phone',async()=>{
      await client.unpair(); closeDialog(); toast('Phone unpaired.');
    },'cx-danger'))));
  },'cx-subtle');
  const addressBtn = button('Update computer address',()=>mobileAddress(),'cx-subtle');
  const heroCopy = group('cx-hero-copy',status,syncTitle,syncBody,actions(pairBtn,syncBtn,addressBtn,unlinkBtn),syncMeta);
  const path = group('cx-device-path',icon('desktop'),el('span','cx-dotted-path'),icon('phone'));
  path.setAttribute('aria-hidden','true');
  hero.append(heroCopy,path);
  const updateCard=demo?null:section('App updates','refresh','Check GitHub for a new release of Daymark.');
  let stopUpdates;
  if (updateCard) {
    updateCard.classList.add('cx-updates');
    const title=updateCard.querySelector('h2');
    title.id='cx-updates-heading';
    updateCard.setAttribute('aria-labelledby',title.id);
    const updates=updatesFor(client);
    const installed=el('p','cx-update-version');
    const message=el('p','cx-update-message');
    message.setAttribute('role','status');
    message.setAttribute('aria-live','polite');
    const check=button('Check for updates',()=>updates.check());
    const refresh=button('Refresh installed version',()=>updates.load());
    const actionLabel=android?'Download update':'Install update';
    const install=button(actionLabel,()=>{
      const {currentVersion,latestVersion,state,phase}=updates.current;
      if ((phase!=='ready' && !(android && phase==='started')) || state!=='available') return;
      const heading=android?'Download Daymark update?':'Install Daymark update?';
      const explain=android?'Choose a browser if Android asks. Open the downloaded APK and tap Update.':
        'Daymark will download and verify the installer. Close this window once setup opens, then reopen Daymark from Start after installation.';
      const start=button(actionLabel,()=>{
        closeDialog();
        if (active) return updates.install(latestVersion);
      },'cx-primary');
      dialog(heading,panel(para('Update Daymark from '+currentVersion+' to '+latestVersion+'.'),para(explain),actions(button('Cancel',closeDialog),start)));
    },'cx-primary');
    updateCard.append(installed,message,actions(install,check,refresh));
    stopUpdates=updates.subscribe(({currentVersion,latestVersion,state,phase,error})=>{
      installed.hidden=!currentVersion;
      installed.textContent=currentVersion?'Installed version '+currentVersion:'';
      const available=state==='available';
      const started=phase==='started', uncertain=phase==='uncertain';
      const pending=['checking','installing','loading'].includes(phase);
      const finishedOnWindows=!android && (started || uncertain);
      const needsLocal=!currentVersion && !pending && !finishedOnWindows;
      const text={
        loading:'Reading the installed version…',checking:'Checking GitHub for updates…',
        installing:android?'Opening the update in your browser…':'Downloading and verifying the Windows installer…',
        started:android?'Choose a browser if prompted. Open the downloaded APK and tap Update. If you canceled, choose Download update to try again.':'Installer started. Close this window, finish setup, then reopen Daymark from Start.',
        uncertain:'Windows disconnected before confirming setup. Close this window. If Daymark Setup is open, finish it. Then reopen Daymark from Start to check the installed version.'
      };
      message.textContent=error || text[phase] || (available?'Daymark '+latestVersion+' is available.':state==='current'?'Daymark is up to date.':'');
      message.hidden=!message.textContent;
      message.classList.toggle('cx-update-error',!!error || uncertain);
      install.hidden=!available || finishedOnWindows || phase==='loading';
      install.disabled=pending;
      check.hidden=needsLocal || finishedOnWindows || phase==='installing';
      check.disabled=pending;
      check.classList.toggle('cx-primary',!available);
      refresh.hidden=!needsLocal;
      refresh.disabled=pending;
    });
    if (!updates.current.currentVersion && updates.current.phase==='ready') updates.load();
  }
  const devicesCard = section('Paired devices','devices','Phones with access to your Windows ledger.');
  const deviceList = group('cx-device-list');
  const refreshDevices = button('Refresh device list',loadDevices,'cx-subtle');
  const disableSync = button('Turn off phone sync',()=>confirm('Turn off phone sync?', 'Daymark will stop listening on your local network. Paired phones keep their records and can reconnect when you enable phone sync again.', 'Turn off phone sync',async()=>{
    await request('POST','/api/sync/disable',{});
    await loadNetwork();
    closeDialog(); toast('Phone sync is off.');
  },true),'cx-subtle');
  const stopHost = button('Stop Windows host',()=>confirm('Stop Daymark on Windows?', 'Phone sync and agent access will pause. Close this window after stopping, then open Daymark again when you want to resume.', 'Stop host',async()=>{
    await request('POST','/api/host/quit',{});
    closeDialog(); toast('Host stopped. Close this window and open Daymark to resume.');
  },true),'cx-subtle');
  const hostOptions = el('details','cx-details cx-host-options');
  hostOptions.append(el('summary',null,'Windows host options'),para('Closing the window keeps Daymark running in the background.'),actions(disableSync,stopHost));
  devicesCard.append(deviceList,actions(refreshDevices),hostOptions);
  const agentsCard = section('Agent access','agent',android
    ? 'On your Windows computer, connect a desktop AI agent to your ledger from this page.'
    : 'Connect a desktop agent to analyze your ledger. You choose whether it can make changes.');
  const grantStatus = el('p','cx-meta');
  const setupBtn = button('Set up agent access',()=> {
    if (grant?.enabled) return showAgentConfig(grant.config);
    chooseAgentScope();
  });
  const changePermissions=button('Change permissions',chooseAgentScope,'cx-subtle');
  function chooseAgentScope() {
    const editing=!!grant?.enabled;
    const fields=el('fieldset','cx-agent-choices');
    fields.append(el('legend',null,'Ledger permissions'));
    const choices=[
      ['read','Analysis only','Read transactions, spending summaries, and your saved plan.'],
      ['write','Read and edit','Also add, edit, and delete transactions, import records, and change your plan.']
    ];
    for(const [value,title,hint] of choices){
      const radio=el('input');radio.type='radio';radio.name='agent-scope';radio.value=value;radio.checked=value===(grant?.scope || 'read');
      radio.setAttribute('aria-label',title);
      const label=el('label','cx-agent-option');
      label.append(radio,group('cx-agent-option-copy',el('strong',null,title),el('small',null,hint)));
      fields.append(label);
    }
    const save=button(editing?'Save permissions':'Enable agent access',async()=>{
      const scope=fields.querySelector(':checked').value;
      grant=await request('PUT','/api/agent',{scope});
      if(!active)return;
      paintGrant();
      showAgentConfig(grant.config);
    },'cx-primary');
    dialog(editing?'Change agent permissions':'Set up agent access',panel(fields,
      para(editing?'The MCP configuration stays the same. Changing access replaces the direct API token.':'A desktop agent configured on this Windows account can use this access while Daymark is running. You can revoke it here.'),
      actions(button('Cancel',closeDialog),save)));
  }
  function showAgentConfig(config) {
    const text = JSON.stringify(config,null,2);
    const output = readout(text);
    output.rows = 6;
    const advanced = el('details','cx-details');
    const permission=grant?.scope==='write'?'read and change the ledger':'read the ledger for analysis';
    advanced.append(el('summary',null,'Direct API access'),para('A local client can use this token to '+permission+'.'));
    const reveal = button('Reveal API token',async()=>{
      const {url,token} = await request('GET','/api/agent');
      if (!advanced.isConnected) return;
      reveal.remove();
      const secret = readout(token);
      secret.rows = 2;
      advanced.append(field('Local API address',readout(url)),field('Bearer token',secret),actions(button('Copy token',()=>copy(token,'Agent token copied.'))));
    },'cx-subtle');
    advanced.append(actions(reveal));
    dialog('Connect your desktop agent',panel(para('Add this server to the MCP settings in your agent, then restart its connection. Keep Daymark running on Windows while the agent uses it.'),field('MCP server configuration',output),actions(button('Copy configuration',()=>copy(text,'MCP configuration copied.'),'cx-primary')),advanced));
  }
  const revokeAgent = button('Revoke access',()=>confirm('Revoke agent access?', 'Connected agents will lose access to this ledger. You can grant a new connection later.', 'Revoke access',async()=>{
    await request('POST','/api/agent/revoke',{});
    grant = {enabled:false};
    paintGrant();
    closeDialog(); toast('Agent access revoked.');
  },true),'cx-danger-link');
  function paintGrant() {
    grantStatus.textContent = !grant ? 'Checking permissions…' : grant.enabled ? (grant.scope==='write'?'Read and edit enabled.':'Analysis-only access enabled.') : 'Agent access is off.';
    setupBtn.disabled=!grant;
    setupBtn.textContent = grant?.enabled ? 'Show configuration' : 'Set up agent access';
    revokeAgent.hidden = !grant?.enabled;
    changePermissions.hidden = !grant?.enabled;
  }
  if (!android && !demo) agentsCard.append(grantStatus,actions(setupBtn,changePermissions,revokeAgent));

  const backups = section('Backup & restore','archive','A JSON backup includes your entries and plan. A CSV contains transactions for a spreadsheet. Both files contain financial details in plain text.');
  const lastBackup = el('p','cx-meta');
  const restoreNote = el('p','cx-restore-status');
  restoreNote.setAttribute('role','status');
  const receiptDetails = button('View restore details',()=>{
    const receipt=client.snapshot().lastRestore;
    if (!receipt) return;
    const labels={queued:'Waiting',acknowledged:'Confirmed on Windows',alreadyOnWindows:'Already on Windows (identical)',conflicts:'Needs review',keptWindows:'You kept the Windows version',retainedOnWindows:'Windows version retained (older receipt)',changed:'Superseded by a later change'};
    const items=el('ul','cx-receipt-items');
    const priority={conflicts:0,keptWindows:1,retainedOnWindows:1,changed:2,queued:3,acknowledged:4,alreadyOnWindows:5};
    const ordered=[...(receipt.items || [])].sort((a,b)=>(priority[a.state]??0)-(priority[b.state]??0));
    let index=0;
    const more=button('Show more changes',appendPage,'cx-subtle');
    function appendPage() {
      const stop=Math.min(index+40,ordered.length);
      for (;index<stop;index++) {
        const item=ordered[index],row=el('li');
        row.append(el('strong',null,item.kind==='plan'?'Savings plan':item.label || 'Transaction'),el('span',null,labels[item.state] || 'Unconfirmed'));
        items.append(row);
      }
      more.hidden=index>=ordered.length;
    }
    appendPage();
    dialog('Latest backup restore',panel(para([receipt.name,dateText(receipt.createdAt,true)].filter(Boolean).join(' · ')),
      para(restoreOutcome(receipt,client.snapshot().platform,client.snapshot().paired)),items,actions(more,button('Done',closeDialog))));
  },'cx-subtle');
  function paintBackupStatus(current=client.snapshot()) {
    const history = backupHistory(current.workspaceId);
    lastBackup.textContent = history.savedAt ? 'Last backup on this device was ' + dateText(history.savedAt,true) + '.' : 'No saved backup recorded on this device.';
    const receipt = current.lastRestore;
    restoreNote.hidden = receiptDetails.hidden = !receipt;
    if (receipt) restoreNote.textContent = 'Latest restore · ' + restoreOutcome(receipt,current.platform,current.paired);
  }
  const picker = el('input','cx-file');
  picker.type = 'file';
  picker.accept = 'application/json,.json';
  picker.hidden = true;
  picker.addEventListener('change',async()=>{
    const file = picker.files?.[0];
    picker.value = '';
    if (!file) return;
    try {
      if (file.size > 32 * 1024 * 1024) throw Error('Choose a backup smaller than 32 MB.');
      const backup = readBackup(await file.text());
      if (active) reviewRestore(backup,file.name);
    } catch(e) { inlineError(backups,e.message); }
  });
  function reviewRestore(backup,name) {
    const original = client.snapshot();
    const {fresh,deleted,existing,changed,restorePlan,planDiffers} = previewBackup(backup,original);
    const missing = [...fresh,...deleted];
    const planBox = el('input'); planBox.type='checkbox';
    const planLabel = el('label','cx-option');
    planLabel.append(planBox,'Replace my current savings plan with the backup’s plan');
    planLabel.hidden = !planDiffers;
    const detail = para(plural(fresh.length,'new transaction') + ' to add. ' + (deleted.length ? plural(deleted.length,'deleted transaction')+' to restore. ' : '') + plural(existing,'existing transaction') + ' will be skipped.' + (changed ? ' Your ledger keeps its version of ' + plural(changed,'edited transaction') + '.' : ''));
    const submit = button('Restore backup',async()=>{
      if (client.snapshot().workspaceId !== original.workspaceId) throw Error('The active ledger changed. Open the backup again in the ledger you want to restore.');
      const options={name,workspaceId:original.workspaceId,expectedTombstones:original.tombstones};
      if (planBox.checked) Object.assign(options,{plan:restorePlan,planVersion:original.planVersion});
      const receipt = await client.restoreBackup(backup.entries,options);
      closeDialog(); paintBackupStatus();
      const latest=client.snapshot();
      toast(restoreOutcome(receipt,latest.platform,latest.paired));
    },'cx-primary');
    submit.disabled = !missing.length;
    planBox.addEventListener('change',()=>{submit.disabled = !missing.length && !planBox.checked;});
    dialog('Review backup',panel(detail,planLabel,actions(button('Cancel',closeDialog),submit)));
  }
  const saveContext={client,notify:toast,openDialog:dialog,closeDialog};
  if (!demo) backups.append(lastBackup,picker,actions(button('Export backup',()=>exportLedger(saveContext)),button('Restore backup',()=>picker.click(),'cx-subtle'),button('Export transactions CSV',()=>exportLedger(saveContext,'csv'),'cx-subtle')),restoreNote,receiptDetails);

  const recoveryCard = section('Ledger recovery','archive','Review entries and waiting changes saved on this phone, including ledgers from earlier pairings.');
  const recoveryRows = group('cx-recovery-list');
  recoveryCard.append(recoveryRows);
  let archived=[], recoveryGeneration=0, recoveryScope, rowsKey='';
  function dateKey(){return new Date().toISOString().slice(0,10);}
  async function saveRecovery(id,portable=false) {
    if (!id || !android) throw Error('Choose a ledger stored on this phone.');
    const archive=await client.exportRecovery(id);
    const content=recoveryExport(archive,id,portable);
    const filename='Daymark-'+(portable?'portable-backup-':'phone-recovery-')+dateKey()+'.json';
    const result=await request('POST','/native/export',{filename,mimeType:'application/json',text:JSON.stringify(content,null,2)});
    if (!result?.saved) throw Error('Android did not confirm that the file was saved.');
    toast(portable?'Portable backup saved.':'Detailed recovery file saved.');
  }
  async function recoveryOptions(scope,label) {
    const archive=await client.exportRecovery(scope);
    if (!active) return;
    const {items,total}=recoveryPreview(archive);
    const conflicts=Object.keys(archive.conflicts || {}).length;
    const lastSync=archive.lastSync && dateText(archive.lastSync);
    const facts=[plural(archive.entries.length,'entry'),lastSync?'Last synced '+lastSync:'No previous sync recorded'];
    if (conflicts) facts.push(plural(conflicts,'unresolved conflict'));
    const summary=group('cx-recovery-summary',el('strong',null,label),para(facts.join(' · ')));
    const waiting=el('section','cx-recovery-preview');
    waiting.append(el('h3',null,'Waiting changes'));
    if (total) {
      const list=el('ul','cx-recovery-items');
      list.setAttribute('aria-label','Waiting changes');
      for (const item of items) {
        const row=el('li');
        row.append(el('strong',null,item.title),el('span',null,item.detail));
        list.append(row);
      }
      waiting.append(list);
      if (total>items.length) waiting.append(para('Showing the first '+items.length+' of '+total+' waiting changes. The detailed recovery file includes all '+total+'.'));
    } else waiting.append(para('No changes waiting for Windows.'));
    const portable=group('cx-export-choice',button('Export portable backup',()=>saveRecovery(scope,true),'cx-primary'),
      para('Choose this JSON file in Restore backup to review the entries and savings plan. It contains the phone’s current values.'));
    const detailed=group('cx-export-choice',button('Export detailed recovery file',()=>saveRecovery(scope)),
      para('Save the entries, plan, waiting changes and conflicts for this ledger. This file records pending deletions and edits for inspection.'));
    dialog('Phone ledger recovery',panel(summary,waiting,group('cx-recovery-exports',portable,detailed),para('Both files contain private financial details.'),actions(button('Done',closeDialog,'cx-subtle'))));
  }
  function paintRecovery(state) {
    if (!android || demo) { recoveryCard.hidden=true; return; }
    const key=JSON.stringify([state.workspaceId,state.paired,state.pending,state.entries.length,state.planVersion,state.lastSync,archived]);
    if (key===rowsKey) return;
    rowsKey=key;
    const hasCurrent=state.workspaceId && (state.paired||state.entries.length||state.pending||state.planVersion);
    recoveryCard.hidden=!hasCurrent && !archived.length;
    recoveryRows.replaceChildren();
    function add(id,title,detail) {
      const copy=group('cx-device-copy',el('strong',null,title),el('small',null,detail));
      copy.id='cx-ledger-summary-'+recoveryRows.childElementCount;
      const open=button('Open recovery options',()=>recoveryOptions(id,title));
      open.setAttribute('aria-describedby',copy.id);
      open.setAttribute('aria-haspopup','dialog');
      recoveryRows.append(group('cx-row',copy,open));
    }
    function detail(entries,pending,lastSync) {
      const date=lastSync && dateText(lastSync);
      return [plural(entries,'entry'),plural(pending,'waiting change'),date?'Last synced '+date:'No previous sync recorded'].join(' · ');
    }
    if (hasCurrent) add(state.workspaceId,'Current phone ledger',detail(state.entries.length,state.pending,state.lastSync));
    for (const item of archived) {
      add(item.id,formerLedgerTitle(item),detail(item.entryCount,item.pending,item.lastSync));
    }
  }
  async function loadRecovery(state) {
    if (!android||demo||!state.workspaceId) return;
    const generation=++recoveryGeneration;
    try {
      const list=await client.recoveryWorkspaces();
      if (!active||generation!==recoveryGeneration) return;
      archived=list; paintRecovery(client.snapshot());
    } catch(err){
      if (active && generation===recoveryGeneration) { recoveryCard.hidden=false; inlineError(recoveryCard,err.message); }
    }
  }
  const conflicts = el('section','cx-card cx-conflicts');
  function statementCard(heading,entry) {
    const card=group('cx-proposed-entry',el('h3',null,heading),el('strong',null,entry.title));
    const fields=el('dl');
    for (const [name,value] of [['Date',entry.date],['Amount',entry.amount],['Type',entry.entryType]]) {
      if (value) fields.append(el('dt',null,name),el('dd',null,value));
    }
    card.append(fields);
    return card;
  }
  function reviewRemovedImport(c) {
    const scope=client.snapshot().workspaceId;
    const review=removedImportReview(c);
    const mode=importConflictKind(c);
    const skip=button('Skip this import',()=>decide('remote'),'cx-primary');
    const add=review.addLabel && c.local ? button(review.addLabel,()=>decide('local')) : null;
    let submitting=false;
    async function decide(choice) {
      if (submitting) return;
      submitting=true;
      skip.disabled=true;
      if (add) add.disabled=true;
      try {
        const snapshot=client.snapshot();
        if (snapshot.workspaceId!==scope) throw Error('The active ledger changed. Reopen Connections to review its waiting changes.');
        const latest=snapshot.conflicts.find(row=>row.id===c.id);
        if (!latest) { closeDialog(); toast('This statement row has already been reviewed.'); return; }
        const latestMode=importConflictKind(latest);
        if (latestMode!==mode || latest.version!==c.version || latest.removalReview!==c.removalReview || latest.awaitingRemote!==c.awaitingRemote) {
          if (latestMode) reviewRemovedImport(latest); else compareConflict(latest);
          toast('This match changed. Review the updated details.');
          return;
        }
        if (mode==='overlap') await client.resolveConflict(c.id,choice,c.version,c.removalReview);
        else await client.resolveConflict(c.id,'remote',c.version);
        closeDialog();
        toast(choice==='remote'?'Statement row skipped.':'Separate transaction queued for Windows.');
      } finally {
        submitting=false;
        skip.disabled=false;
        if (add) add.disabled=false;
      }
    }
    dialog(review.heading,panel(para(review.match),statementCard('Proposed transaction',review.proposed),
      review.windows && statementCard('On Windows',review.windows),para(review.hint),actions(skip,add)));
  }
  function compareConflict(c) {
    const heads = c.kind === 'plan' ? ['Plan on this device','Plan on Windows'] : ['This device','Windows ledger'];
    function values(obj) {
      if (!obj) return para('Deleted');
      const dl = el('dl','cx-diff');
      const money = cents => new Intl.NumberFormat(undefined,{style:'currency',currency:'USD'}).format(cents/100);
      const fields = c.kind === 'plan' ? [
        ['Starting balance',money(obj.startingCents)],['Start date',obj.savingsStartDate],['Monthly income',money(obj.monthlyIncomeCents)],
        ['Monthly expenses',money(obj.monthlyExpenseCents)],['Cutback',money(obj.cutCents) + ' / ' + obj.cutFrequency],
        ['Retirement account',obj.accountType === 'roth' ? 'Roth IRA' : '401(k)'],['Retirement balance',money(obj.retirementCents)],
        ['Monthly contribution',money(obj.contributionCents)],['Monthly match',money(obj.matchCents)],['Annual growth',obj.annualRate + '%'],['Years',obj.years],
      ] : [['Name',obj.label],['Kind',obj.kind],['Amount',money(obj.amountCents)],['Date',obj.date],['Category',obj.category],['Note',obj.note]];
      if (c.kind==='plan') {
        const limits=Object.entries(obj.monthlyLimits || {});
        if (!limits.length) fields.push(['Monthly targets','None']);
        for (const [category,cents] of limits) fields.push(['Monthly target · '+category,money(cents)]);
        const templates=obj.recurringEntries || [];
        if (!templates.length) fields.push(['Monthly repeats','None']);
        for (const t of templates) fields.push(['Monthly repeat · '+t.label,money(t.amountCents)+' · '+t.kind+' · '+t.category+' · day '+t.day+' from '+t.startMonth]);
      }
      for (const [k,v] of fields) if (v !== '' && v != null) dl.append(el('dt',null,k),el('dd',null,String(v)));
      return dl;
    }
    const decision = async choice => { await client.resolveConflict(c.id,choice,c.version); closeDialog(); toast('Conflict resolved.'); };
    const options = [c.local,c.remote].map((v,i)=>group('cx-version',el('h3',null,heads[i]),values(v),button(i?'Use Windows version':'Keep this version',()=>decision(i?'remote':'local'))));
    dialog('Choose which version to keep',panel(para(c.label || 'This record changed on two devices.'),group('cx-compare',...options)));
  }
  function paintConflicts(list) {
    conflicts.hidden = !list.length;
    conflicts.replaceChildren();
    if (!list.length) return;
    const hasImport=list.some(importConflictKind);
    const description=hasImport?'Review each waiting change. Statement rows held for a decision are excluded from your totals.':'These records changed in two places. Choose the version you want to keep.';
    conflicts.append(group('cx-section-head',icon('alert'),el('h2',null,'Changes to review')),para(description));
    for (const c of list) {
      if (importConflictKind(c)) {
        const copy=group('cx-device-copy',el('strong',null,c.local?.label || 'Statement transaction'),el('small',null,'Statement import'));
        conflicts.append(group('cx-row',copy,button('Review import',()=>reviewRemovedImport(c))));
      } else {
        conflicts.append(group('cx-row',el('strong',null,c.label || 'Savings plan'),button('Compare',()=>compareConflict(c))));
      }
    }
  }
  let conflictKey;
  function paint(state) {
    if (!active) return;
    snapshot = state || client.snapshot();
    const {paired,pending,status:stateName,lastSync,error} = snapshot;
    const blocked = stateName === 'locked' || stateName === 'loading';
    const labels = {loading:'Opening ledger',local:'On this device',syncing:'Syncing',synced:'Up to date',offline:'Offline',conflict:'Review needed',locked:'Reconnect',error:'Needs attention'};
    status.textContent = demo ? 'Sample ledger' : (labels[stateName] || 'On this device');
    status.dataset.state = stateName;
    syncTitle.textContent = demo ? 'Explore with sample data' : android ? (paired ? 'Paired with Windows' : 'This phone’s ledger') : 'Your Windows ledger';
    syncBody.textContent = demo ? 'Switch to your own ledger to pair devices, enable agents, or manage backups.' : android
      ? (paired ? 'Changes sync when this phone can reach Daymark on your computer.' : 'You can work offline on this phone. Pair with Daymark on Windows to open the ledger on that computer.')
      : network?.running ? 'Phone sync is on. Paired phones can reach this computer over the same Wi-Fi.'
      : network?.enabled ? 'Phone sync is enabled and waiting for a usable network connection on this computer.'
      : 'Your records stay on this computer. Enable phone sync to share this ledger with your Android phone over the same Wi-Fi.';
    syncMeta.textContent = demo ? '' : [pending ? plural(pending,'change') + ' waiting to sync' : '', lastSync ? (android?'Last synced ':'Last checked ') + dateText(lastSync,true) : '', error || ''].filter(Boolean).join(' · ');
    syncMeta.hidden = !syncMeta.textContent;
    pairBtn.hidden = demo || (android && paired);
    syncBtn.hidden = demo || (android && !paired);
    unlinkBtn.hidden = demo || !android || !paired;
    addressBtn.hidden = demo || !android || !paired;
    if (!android) {
      pairBtn.textContent = network?.running ? 'Pair an Android device' : network?.enabled ? 'Restart phone sync' : 'Enable phone sync';
      disableSync.hidden = !network?.enabled;
    }
    if (!pairBtn.hasAttribute('aria-busy')) pairBtn.disabled = !android && (blocked || !network);
    if (!syncBtn.hasAttribute('aria-busy')) syncBtn.disabled = stateName === 'syncing' || blocked;
    devicesCard.hidden = android || demo;
    const changed = JSON.stringify(snapshot.conflicts || []);
    if (changed !== conflictKey) { paintConflicts(snapshot.conflicts || []); conflictKey = changed; }
    if (!demo) paintBackupStatus(snapshot);
    paintRecovery(snapshot);
    if (recoveryScope!==snapshot.workspaceId) {
      recoveryScope=snapshot.workspaceId;
      loadRecovery(snapshot);
    }
  }
  async function loadNetwork() {
    const state = await request('GET','/api/sync');
    if (!active) return;
    network = state;
    paint(client.snapshot());
    if (state.error) inlineError(devicesCard,state.error);
  }
  async function loadDevices() {
    if (android || demo) return;
    const reply = await request('GET','/api/devices');
    if (!active) return;
    devices = reply.devices || [];
    deviceList.replaceChildren();
    if (!devices.length) deviceList.append(group('cx-empty',icon('phone'),el('span',null,'No phones paired yet.')));
    for (const d of devices) {
      const name = d.name || 'Android phone';
      const forget = button('Revoke',()=>confirm('Revoke this phone?',name + ' will be disconnected from your Windows ledger. A new pairing code will be needed to reconnect.', 'Revoke phone',async()=>{
        await request('DELETE','/api/devices/'+encodeURIComponent(d.id)); closeDialog(); await loadDevices(); toast('Phone access revoked.');
      },true),'cx-danger-link');
      deviceList.append(group('cx-row',group('cx-device',icon('phone'),group('cx-device-copy',el('strong',null,name),el('small',null,'Paired ' + dateText(d.pairedAt)))),forget));
    }
  }
  async function windowsPair() {
    const credential = await request('GET','/api/pair');
    if (!active) return;
    const {default:qrCode} = await import('./vendor/qrcode.js');
    const addresses = Array.from(new Set([credential.url,...(credential.urls || []),...(credential.addresses || []).map(a=>a.url)].filter(Boolean)));
    const names = new Map((credential.addresses || []).map(a=>[a.url,a.name]));
    const select = el('select','cx-input');
    for (const address of addresses) {
      const name=names.get(address);
      const option = el('option',null,name ? name+' · '+address : address); option.value = address; select.append(option);
    }
    const qr = el('img','cx-qr'); qr.alt = 'One-time Android pairing QR code';
    const expires = para('');
    const copyButton = button('Copy pairing link',()=> {
      if (Date.now() >= Date.parse(credential.expiresAt)) throw Error('This pairing code expired. Generate a new one.');
      return copy(pairingLink({...credential,url:select.value}),'Pairing link copied.');
    },'cx-primary');
    function renderCode() {
      const encoder = qrCode(0,'M');
      encoder.addData(pairingLink({...credential,url:select.value}),'Byte');
      encoder.make(); qr.src = encoder.createDataURL(5,20);
    }
    select.addEventListener('change',renderCode);
    renderCode();
    const manual = el('details','cx-details');
    manual.append(el('summary',null,'Manual pairing details'));
    const address = field('Computer address',select);
    const code = textInput(); code.readOnly = true; code.value = credential.code;
    const pin = readout(credential.fingerprint); pin.rows = 2;
    if (addresses.length===1) manual.append(address);
    manual.append(field('One-time code',code),field('Computer fingerprint',pin));
    const refresh = button('Generate a new code',windowsPair,'cx-subtle');
    const networkChoice = addresses.length>1 ? group('cx-adapter-choice',address,para('Choose the Wi-Fi or Ethernet network your phone can reach. The QR code and pairing link update together.')) : null;
    const title = panel(para('On your phone, scan this QR with your camera, then confirm the connection in Daymark. You can also paste the pairing link into Connections on Android.'),networkChoice,group('cx-pair-display',qr,group('cx-pair-hints',el('strong',null,'Pair over Wi-Fi'),para('Connect both devices to the same network. If Windows asks, allow Daymark on your private network.'),expires)),actions(copyButton,refresh),manual);
    dialog('Pair an Android device',title);
    const updateExpiry = () => {
      if (!active || !title.isConnected || title.closest('dialog')?.open === false) return;
      const seconds = Math.ceil((Date.parse(credential.expiresAt)-Date.now())/1000);
      if (seconds <= 0) {
        expires.textContent='Code expired. Generate a new code to continue.';
        qr.hidden = true; copyButton.disabled = true; code.value = 'Expired'; return;
      }
      expires.textContent='One-time link expires in ' + Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0') + '.';
      setTimeout(updateExpiry,1000);
    };
    updateExpiry();
    const known = new Set(devices.map(item=>item.id));
    const watch = async() => {
      if (!active || !title.isConnected || title.closest('dialog')?.open === false) return;
      try {
        await loadDevices();
        if (active && title.isConnected && title.closest('dialog')?.open !== false && devices.some(item=>!known.has(item.id))) {
          closeDialog(); toast('Your Android device is paired.'); return;
        }
      } catch { /* The visible expiry and refresh control remain usable while disconnected. */ }
      if (Date.now() < Date.parse(credential.expiresAt)) setTimeout(watch,4000);
    };
    setTimeout(watch,4000);
  }
  async function mobilePair(initial) {
    const paste = el('textarea','cx-input'); paste.rows = 3; paste.placeholder='daymark://pair?…'; paste.spellcheck=false;
    const manual = el('details','cx-details');
    manual.append(el('summary',null,'Enter details manually'));
    const address = textInput('https://192.168.1.10:47832'), code = textInput(), fingerprint = textInput();
    manual.append(field('Computer address',address),field('One-time code',code),field('Computer fingerprint',fingerprint));
    if (initial?.url) paste.value = pairingLink(initial);
    const connect = button('Review connection',()=>{
      const details = parsePairing(paste.value.trim() || {url:address.value,code:code.value,fingerprint:fingerprint.value});
      confirm('Connect to this computer?', 'Verify that ' + details.url + ' matches the address shown in Daymark on Windows. First-time pairing brings your phone entries into Windows. When switching computers, entries from a previously paired ledger stay in Ledger recovery.', 'Pair and sync',async()=>{
        await client.pair(details); closeDialog(); toast('Phone paired with Windows.');
      });
    },'cx-primary');
    dialog('Connect to Windows',panel(para('In Daymark on your computer, open Connections and choose Pair an Android device. Copy the one-time link here.'),field('Pairing link',paste),manual,actions(connect)));
  }
  function pairingChanged(previous,details,needsNewCode) {
    const original=client.snapshot();
    const scope=original.workspaceId;
    const pending=plural(original.pending,'waiting change');
    const hints=el('details','cx-details');
    hints.append(el('summary',null,'Connection details'),
      para('Previously paired address · '+previous.url),
      para('Address to review · '+details.url));
    const before=field('Current computer fingerprint',readout(previous.fingerprint || 'Unknown'));
    const after=field('Fingerprint in the new connection',readout(details.fingerprint || 'Unknown'));
    hints.append(before,after);
    const proceed=()=>{
      const instruction=needsNewCode?'Generate a fresh pairing code on Windows for the next step.':'You will review the scanned address before starting a new pairing.';
      confirm('Switch phone ledgers?', 'This stops your current pairing. The old entries and '+pending+' stay available under Ledger recovery. A new pairing opens a separate ledger. '+instruction, 'Unpair and continue',async()=>{
        const now=client.snapshot();
        if (!now.paired || now.workspaceId!==scope) throw Error('The phone’s active ledger changed. Reopen Connections to review its pairing.');
        await client.unpair();
        await mobilePair(needsNewCode ? undefined : details);
      },true);
    };
    dialog('This pairing has a new identity',panel(para('A restored or reinstalled copy of Daymark on the same computer can have a new identity. Another computer can also have a different identity. Check the address on the Windows screen before choosing a new pairing.'),
      para('Your phone retains '+plural(original.entries.length,'entry')+' and '+pending+' for its current ledger. Export the recovery file to preserve its entries, pending edits, deletions and plan.'),
      hints,actions(button('Export detailed recovery file',()=>saveRecovery(scope),'cx-primary'),button('Keep current pairing',closeDialog),button('Review new pairing',proceed,'cx-subtle'))));
  }
  async function mobileAddress(initial) {
    const previous = await request('GET','/native/status');
    if (!active) return;
    if (!previous?.paired) return mobilePair(initial);
    const pin = String(previous.fingerprint || '').toLowerCase().replaceAll(':','');
    function review(details) {
      if (details.fingerprint !== pin) {
        pairingChanged(previous,details,!details.code);
        return;
      }
      const count = client.snapshot().pending;
      const waiting = count ? ' Your ' + plural(count,'waiting change') + ' will stay with this ledger.' : '';
      confirm('Update computer address?', 'Daymark will verify ' + details.url + ' with this computer’s saved fingerprint before changing the connection.' + waiting, 'Update address',async()=>{
        try { await request('POST','/native/reconnect',details); }
        catch(error) {
          if (error.status!==409) throw error;
          pairingChanged(previous,details,true);return;
        }
        closeDialog();
        toast('Computer address verified and updated.');
        await client.sync();
      });
    }
    if (initial) { review(parsePairing(initial)); return; }
    const address=textInput('https://192.168.1.10:47832');
    address.inputMode='url';
    dialog('Update computer address',panel(para('If Windows moved to a new address, copy it from the pairing screen on that computer. You can also paste its pairing link here. The old address can be offline.'),
      para('Your saved computer address is '+previous.url+'.'),
      field('New computer address',address), actions(button('Verify address',()=>{
        const text=address.value.trim();
        const details=text.startsWith('daymark:') || text.startsWith('{') ? parsePairing(text) : {url:computerAddress(text),fingerprint:pin};
        review(details);
      },'cx-primary'))));
  }
  let displayedIntent = '';
  let checkingIntent = false;
  const checkIntent = async() => {
    if (!android || demo || !active || checkingIntent) return;
    checkingIntent=true;
    try {
      let info,legacy=false;
      try { info=await request('POST','/native/pair-intent/consume',{}); }
      catch(err){
        if (![404,405].includes(err.status)) throw err;
        info=await request('GET','/native/pair-intent');legacy=true;
      }
      if (!info?.url || !active) return;
      const value = pairingLink(info);
      if (legacy && value===displayedIntent) return;
      displayedIntent = value;
      if (client.snapshot().paired) {
        await mobileAddress(info);
        return;
      }
      await mobilePair(info);
    } catch { /* Manual pairing is available even without an Android link intent. */ }
    finally {checkingIntent=false;}
  };
  const grid = group('cx-grid',updateCard,devicesCard,agentsCard,backups);
  page.append(heading,hero,conflicts,grid,recoveryCard);
  container.replaceChildren(page);
  paintGrant(); paint(snapshot);
  if (!android && !demo) {
    loadDevices().catch(err=>{if(active) inlineError(devicesCard,err.message);});
    loadNetwork().catch(err=>{if(active) inlineError(devicesCard,err.message);});
    request('GET','/api/agent/status').then(reply=>{if(active){grant=reply;paintGrant();}}).catch(err=>{if(active) inlineError(agentsCard,err.message);});
  }
  const unsubscribe = client.subscribe(paint);
  let stopPlaid;
  if (!android && !demo && snapshot.status !== 'locked' && snapshot.status !== 'loading') {
    const slot = group('cx-plaid-slot');
    page.append(slot);
    import('./plaid.js').then(({mountPlaid})=>{
      if (active) stopPlaid = mountPlaid(slot,{client,notify,openDialog,closeDialog});
    }).catch(err=>{ if (active) inlineError(slot,'Optional bank connections could not open. ' + err.message); });
  }
  window.addEventListener('daymark-pair-intent',checkIntent);
  const refreshBackup=()=>paintBackupStatus();
  window.addEventListener('daymark-backup-history',refreshBackup);
  window.addEventListener('storage',refreshBackup);
  checkIntent();
  return () => {active = false; unsubscribe?.(); stopUpdates?.(); stopPlaid?.(); window.removeEventListener('daymark-pair-intent',checkIntent);
    window.removeEventListener('daymark-backup-history',refreshBackup);window.removeEventListener('storage',refreshBackup);};
}

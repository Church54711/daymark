import {makeBackup, pairingLink, parsePairing, previewBackup, readBackup} from './connections-data.js';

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
    const target = b.closest('.cx-panel, .cx-card, .cx-hero, .cx-section') || b.parentElement;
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
const plural = (count, unit) => count + ' ' + unit + (count === 1 ? '' : 's');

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
  const syncBtn = button('Sync now',async()=>{await client.sync();});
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
    const pending = count ? ' The phone holds ' + plural(count,'pending change') + ' for this computer. Pair with the same computer again to send them.' : '';
    confirm('Unpair this phone?', 'This phone will stop syncing. Its local copy stays available.' + pending, 'Unpair phone',async()=>{
      await client.unpair(); closeDialog(); toast('Phone unpaired.');
    },true);
  },'cx-subtle');
  const heroCopy = group('cx-hero-copy',status,syncTitle,syncBody,actions(pairBtn,syncBtn,unlinkBtn),syncMeta);
  const path = group('cx-device-path',icon('desktop'),el('span','cx-dotted-path'),icon('phone'));
  path.setAttribute('aria-hidden','true');
  hero.append(heroCopy,path);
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
    : 'Let a desktop agent read transactions, add or edit entries, and update your savings plan through MCP.');
  const grantStatus = el('p','cx-meta');
  const setupBtn = button('Set up agent access',()=> {
    if (grant?.enabled) return showAgentConfig(grant.config);
    confirm('Give an agent ledger access?', 'A client configured on this Windows account can read, edit, and delete transactions and change your plan while Daymark is running. You can revoke this connection here.', 'Enable agent access',async()=>{
      const {url,token} = await request('GET','/api/agent');
      const result = await request('POST','/api/ai/agent-config',{url,token});
      grant = {enabled:true,config:result.config};
      paintGrant();
      showAgentConfig(result.config);
    });
  });
  function showAgentConfig(config) {
    const text = JSON.stringify(config,null,2);
    const output = readout(text);
    output.rows = 6;
    const advanced = el('details','cx-details');
    advanced.append(el('summary',null,'Direct API access'),para('Use a bearer token with a local client that calls the ledger API directly. Whoever holds this token can read and change the ledger.'));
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
    await request('DELETE','/api/ai/agent-config');
    closeDialog(); toast('Agent access revoked.');
  },true),'cx-danger-link');
  function paintGrant() {
    grantStatus.textContent = grant?.enabled ? 'Access enabled on this Windows account.' : 'Agent access is off.';
    setupBtn.textContent = grant?.enabled ? 'Show configuration' : 'Set up agent access';
    revokeAgent.hidden = !grant?.enabled;
  }
  if (!android && !demo) agentsCard.append(grantStatus,actions(setupBtn,revokeAgent));

  const backups = section('Backup & restore','archive','Save a portable JSON copy of your transactions and plan. The file contains your financial details in plain text.');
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
      if (active) reviewRestore(backup);
    } catch(e) { inlineError(backups,e.message); }
  });
  async function exportBackup() {
    const text = JSON.stringify(makeBackup(client.snapshot()),null,2);
    const filename = 'Daymark-backup-' + new Date().toISOString().slice(0,10) + '.json';
    if (android) await request('POST','/native/export',{filename,mimeType:'application/json',text});
    else {
      const url = URL.createObjectURL(new Blob([text],{type:'application/json'}));
      const a = el('a'); a.href = url; a.download = filename;
      document.body.append(a); a.click(); a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30_000);
    }
    toast('Backup exported.');
  }
  function reviewRestore(backup) {
    const original = client.snapshot();
    const {fresh,existing,changed,planDiffers} = previewBackup(backup,original);
    const planBox = el('input'); planBox.type='checkbox';
    const planLabel = el('label','cx-option');
    planLabel.append(planBox,'Replace my current savings plan with the backup’s plan');
    planLabel.hidden = !planDiffers;
    const detail = para(plural(fresh.length,'new transaction') + ' to add. ' + plural(existing,'existing transaction') + ' will be skipped.' + (changed ? ' Your ledger keeps its version of ' + plural(changed,'edited transaction') + '.' : ''));
    const submit = button('Restore backup',async()=>{
      let added = 0;
      try {
        if (fresh.length) added = await client.importEntries(fresh);
        if (planBox.checked) await client.savePlan(backup.plan,original.planVersion);
      } catch (err) { throw Error(plural(added,'transaction') + ' restored so far. You can retry this backup. ' + (err?.message || '')); }
      closeDialog(); toast(plural(added,'transaction') + ' restored.' + (planBox.checked ? ' Savings plan restored.' : ''));
    },'cx-primary');
    submit.disabled = !fresh.length;
    planBox.addEventListener('change',()=>{submit.disabled = !fresh.length && !planBox.checked;});
    dialog('Review backup',panel(detail,planLabel,actions(button('Cancel',closeDialog),submit)));
  }
  if (!demo) backups.append(picker,actions(button('Export backup',exportBackup),button('Restore backup',()=>picker.click(),'cx-subtle')));
  const conflicts = el('section','cx-card cx-conflicts');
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
    conflicts.append(group('cx-section-head',icon('alert'),el('h2',null,'Changes to review')),para('These records changed in two places. Choose the version you want to keep.'));
    for (const c of list) conflicts.append(group('cx-row',el('strong',null,c.label || 'Savings plan'),button('Compare',()=>compareConflict(c))));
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
    syncTitle.textContent = demo ? 'Explore with sample data' : android ? (paired ? 'Connected to Windows' : 'This phone’s ledger') : 'Your Windows ledger';
    syncBody.textContent = demo ? 'Switch to your own ledger to pair devices, enable agents, or manage backups.' : android
      ? (paired ? 'Changes sync when this phone can reach Daymark on your computer.' : 'Track spending on this phone, or pair with Daymark on Windows to share one ledger.')
      : network?.running ? 'Phone sync is on. Paired phones can reach this computer over the same Wi-Fi.'
      : network?.enabled ? 'Phone sync could not start. Check the network connection and try again.'
      : 'Your records stay on this computer. Enable phone sync to share this ledger with your Android phone over the same Wi-Fi.';
    syncMeta.textContent = demo ? '' : [pending ? plural(pending,'change') + ' waiting to sync' : '', lastSync ? 'Last synced ' + dateText(lastSync,true) : '', error || ''].filter(Boolean).join(' · ');
    syncMeta.hidden = !syncMeta.textContent;
    pairBtn.hidden = demo || (android && paired);
    syncBtn.hidden = demo || (android && !paired);
    unlinkBtn.hidden = demo || !android || !paired;
    if (!android) {
      pairBtn.textContent = network?.running ? 'Pair an Android device' : network?.enabled ? 'Restart phone sync' : 'Enable phone sync';
      disableSync.hidden = !network?.enabled;
    }
    if (!pairBtn.hasAttribute('aria-busy')) pairBtn.disabled = !android && (blocked || !network);
    if (!syncBtn.hasAttribute('aria-busy')) syncBtn.disabled = stateName === 'syncing' || blocked;
    devicesCard.hidden = android || demo;
    const changed = JSON.stringify(snapshot.conflicts || []);
    if (changed !== conflictKey) { paintConflicts(snapshot.conflicts || []); conflictKey = changed; }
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
    const addresses = Array.from(new Set([credential.url,...(credential.urls || [])]));
    const select = el('select','cx-input');
    for (const address of addresses) {
      const option = el('option',null,address); option.value = address; select.append(option);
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
    manual.append(address,field('One-time code',code),field('Computer fingerprint',pin));
    const refresh = button('Generate a new code',windowsPair,'cx-subtle');
    const title = panel(para('On your phone, scan this QR with your camera, then confirm the connection in Daymark. You can also paste the pairing link into Connections on Android.'),group('cx-pair-display',qr,group('cx-pair-hints',el('strong',null,'Pair over Wi-Fi'),para('Connect both devices to the same network. If Windows asks, allow Daymark on your private network.'),expires)),actions(copyButton,refresh),manual);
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
      confirm('Connect to this computer?', 'Pair with ' + details.url + ' and sync your ledger with that computer. Verify this address matches the one shown in Daymark on Windows.', 'Pair and sync',async()=>{
        await client.pair(details); closeDialog(); toast('Phone paired with Windows.');
      });
    },'cx-primary');
    dialog('Connect to Windows',panel(para('In Daymark on your computer, open Connections and choose Pair an Android device. Copy the one-time link here.'),field('Pairing link',paste),manual,actions(connect)));
  }
  let displayedIntent = '';
  const checkIntent = async() => {
    if (!android || demo || !active) return;
    try {
      const info = await request('GET','/native/pair-intent');
      if (!info?.url || !active) return;
      const value = pairingLink(info);
      if (value === displayedIntent) return;
      displayedIntent = value;
      if (client.snapshot().paired) {
        toast('Unpair this phone before connecting it to another computer.');
        return;
      }
      await mobilePair(info);
    } catch { /* Manual pairing is available even without an Android link intent. */ }
  };
  const grid = group('cx-grid',devicesCard,agentsCard,backups);
  page.append(heading,hero,conflicts,grid);
  container.replaceChildren(page);
  paintGrant(); paint(snapshot);
  if (!android && !demo) {
    loadDevices().catch(err=>{if(active) inlineError(devicesCard,err.message);});
    loadNetwork().catch(err=>{if(active) inlineError(devicesCard,err.message);});
    request('GET','/api/ai/agent-config').then(reply=>{if(active){grant=reply;paintGrant();}}).catch(err=>{if(active) inlineError(agentsCard,err.message);});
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
  checkIntent();
  return () => {active = false; unsubscribe?.(); stopPlaid?.(); window.removeEventListener('daymark-pair-intent',checkIntent);};
}

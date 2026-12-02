import { categories, icon, localDate, money } from './ledger-ui.js';

const names = { local: 'Local model', openai: 'OpenAI', claude: 'Claude' };
const samples = {
  local: 'Model ID from your local server',
  openai: 'Model ID from your OpenAI account',
  claude: 'Model ID from your Anthropic account',
};
const maxDetails = 60;
function categoryLabel(key) {
  return Object.hasOwn(categories,key) ? categories[key][0] : key;
}
function entryRange(key, today) {
  if (key === 'all') return { period: 'All recorded dates' };
  const first = key === 'year' ? today.slice(0, 4) + '-01-01' : today.slice(0, 7) + '-01';
  return { period: key === 'year' ? 'Year to date' : 'Month to date', from: first, through: today };
}

export function spendingContext(entries, plan, { period = 'month', details = false, includePlan = false, today = localDate() } = {}) {
  const range = entryRange(period, today);
  const rows = entries.filter(e => !range.from || (e.date >= range.from && e.date <= range.through));
  let incomeCents = 0, expenseCents = 0;
  const categories = new Map();
  for (const e of rows) {
    if (e.kind === 'income') { incomeCents += e.amountCents; continue; }
    expenseCents += e.amountCents;
    const key = categoryLabel(e.category);
    const item = categories.get(key) || { category: key, expenseCents: 0, count: 0 };
    item.expenseCents += e.amountCents;
    item.count += 1;
    categories.set(key, item);
  }
  const result = { ...range, currency: 'USD', entryCount: rows.length, incomeCents, expenseCents,
    categories: [...categories.values()].sort((a,b) => b.expenseCents - a.expenseCents || a.category.localeCompare(b.category)) };
  if (details) {
    const ordered = [...rows].sort((a,b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
    result.entries = ordered.slice(0,maxDetails).map(e => ({
      date: e.date, description: e.label, kind: e.kind, category: categoryLabel(e.category), amountCents: e.amountCents,
    }));
    result.detailCountOmitted = rows.length - result.entries.length;
  }
  if (includePlan) {
    result.savedPlan = {};
    for (const key of ['startingCents','savingsStartDate','monthlyIncomeCents','monthlyExpenseCents','cutCents','cutFrequency','accountType','retirementCents','contributionCents','matchCents','annualRate','years','monthlyLimits']) {
      if (Object.hasOwn(plan,key)) result.savedPlan[key] = plan[key];
    }
  }
  return result;
}

export function localInsight(context, key, cutCategory='') {
  if (!context.entryCount) return { title: 'Your spending story starts here', text: 'Add an entry or import a statement, then explore the categories and habits in your ledger.' };
  if (key === 'flow') {
    const diff = context.incomeCents - context.expenseCents;
    return { title: money(Math.abs(diff)) + (diff < 0 ? ' more spent than received' : diff === 0 ? ' difference' : ' left from logged income'),
      text: 'You recorded ' + money(context.incomeCents) + ' in income and ' + money(context.expenseCents) + ' in expenses for this period.' };
  }
  if (key === 'cut') {
    const selected=context.categories.find(c=>c.category===cutCategory);
    if(selected){
      const reduction=Math.round(selected.expenseCents*.1);
      return {title:money(reduction)+' from a 10% cut in '+selected.category.toLowerCase(),
        text:'You recorded '+money(selected.expenseCents)+' here. For a similar period, spending '+money(selected.expenseCents-reduction)+' would leave '+money(reduction)+' for another priority.'};
    }
    const flexible = context.categories.filter(c => ['Coffee & tea','Dining out','Shopping','Entertainment'].includes(c.category));
    const group = flexible.find(c => c.count > 1) || flexible[0];
    if (!group) return { title: 'Choose a habit you enjoy less', text: 'There are no coffee, dining, shopping or entertainment entries in this period. In Planner, try setting aside a weekly amount that feels comfortable.' };
    const typical = Math.round(group.expenseCents / group.count);
    return { title: money(typical) + ' per ' + group.category.toLowerCase() + ' purchase',
      text: 'That is the average of ' + group.count + (group.count === 1 ? ' entry' : ' entries') + '. If you usually make this purchase weekly, skipping one each week for four weeks would free up about ' + money(typical * 4) + '.' };
  }
  const top = context.categories[0];
  if (!top) return { title: 'Only income in this period', text: 'Add expenses to see which categories account for the biggest share.' };
  const share = Math.round(top.expenseCents / context.expenseCents * 100);
  return { title: top.category + ' leads at ' + money(top.expenseCents), text: 'It accounts for ' + share + '% of your logged spending across ' + top.count + (top.count === 1 ? ' entry.' : ' entries.') };
}

function previewText(ctx) {
  const parts = [ctx.period + (ctx.from ? ' · ' + ctx.from + ' to ' + ctx.through : ''),
    ctx.entryCount + ' entries · Income ' + money(ctx.incomeCents) + ' · Spending ' + money(ctx.expenseCents)];
  for (const c of ctx.categories) parts.push(c.category + ' · ' + money(c.expenseCents) + ' (' + c.count + ')');
  if (ctx.entries) {
    parts.push('', 'Individual entries');
    for (const e of ctx.entries) parts.push([e.date,e.description,e.kind,e.category,money(e.amountCents)].join(' · '));
    if (ctx.detailCountOmitted) parts.push(ctx.detailCountOmitted + ' older entries omitted from individual details.');
  }
  if (ctx.savedPlan) {
    parts.push('', 'Saved plan');
    const fields = { startingCents:'Starting savings', savingsStartDate:'As of', monthlyIncomeCents:'Monthly take-home pay', monthlyExpenseCents:'Monthly expenses', cutCents:'Cutback', cutFrequency:'Cutback frequency', accountType:'Retirement account', retirementCents:'Retirement balance', contributionCents:'Monthly contribution', matchCents:'Monthly employer match', annualRate:'Assumed annual rate (%)', years:'Years' };
    for (const [k,v] of Object.entries(ctx.savedPlan)) {
      if(k==='monthlyLimits'){
        for(const [category,cents] of Object.entries(v || {}))parts.push('Monthly budget · '+categoryLabel(category)+' · '+money(cents));
      } else parts.push(fields[k] + ' · ' + (k.endsWith('Cents') ? money(v) : v || (k==='savingsStartDate'?'Today':0)));
    }
  }
  return parts.join('\n');
}

// Use inert text nodes for model output, with a small set of formatting tags.
export function renderAnswer(target, text) {
  const doc=target.ownerDocument;
  const result=doc.createDocumentFragment();
  let list=null, paragraph=null;
  function appendText(node,value){
    for(const part of value.split(/(\*\*[^*\n]+\*\*)/g)){
      if(part.startsWith('**') && part.endsWith('**') && part.length>4){
        const strong=doc.createElement('strong');
        strong.textContent=part.slice(2,-2);
        node.append(strong);
      } else if(part)node.append(part);
    }
  }
  for(const raw of String(text).split(/\r?\n/)){
    const line=raw.trim();
    if(!line){list=null;paragraph=null;continue;}
    const bullet=/^([-*•]|\d+[.)])\s+(.+)$/.exec(line);
    if(bullet){
      paragraph=null;
      const tag=/^\d/.test(bullet[1])?'ol':'ul';
      if(!list || list.localName!==tag){
        list=doc.createElement(tag);
        if(tag==='ol')list.start=Math.min(9999,parseInt(bullet[1],10));
        result.append(list);
      }
      const item=doc.createElement('li');
      appendText(item,bullet[2]);list.append(item);continue;
    }
    list=null;
    const heading=/^#{1,6}\s+(.+)$/.exec(line);
    if(heading){
      paragraph=null;
      const h=doc.createElement('h4');appendText(h,heading[1]);result.append(h);continue;
    }
    if(!paragraph){paragraph=doc.createElement('p');result.append(paragraph);}
    else paragraph.append(' ');
    appendText(paragraph,line);
  }
  target.replaceChildren(result);
}

function openSettings(config, client, onSaved) {
  const dialog = document.createElement('dialog');
  dialog.className = 'ai-dialog';
  dialog.setAttribute('aria-labelledby','ai-settings-title');
  dialog.innerHTML = '<div class="ai-dialog-head"><div><h2 id="ai-settings-title">Provider settings</h2><p>Choose the model that answers your questions.</p></div><button type="button" class="ai-close" aria-label="Close provider settings">×</button></div>' +
    '<form><label>Provider<select name="provider"><option value="local">Local model</option><option value="openai">OpenAI</option><option value="claude">Claude by Anthropic</option></select></label>' +
    '<label data-endpoint>Server URL<input type="url" name="endpoint" autocomplete="off" spellcheck="false"><small>Use the OpenAI-compatible server running on this PC.</small></label>' +
    '<div class="ai-find-row" data-discovery><button type="button" class="ai-secondary" data-find>Find models</button><small data-model-status role="status"></small></div>' +
    '<label data-model-options hidden>Available models<select name="available"></select></label>' +
    '<label>Model ID<input type="text" name="model" maxlength="200" autocomplete="off" spellcheck="false" required></label>' +
    '<label><span data-key-title>API key</span><input name="apiKey" type="password" autocomplete="new-password" spellcheck="false"><small data-key-hint></small></label>' +
    '<label class="ai-check" data-remove hidden><input type="checkbox" name="removeKey"> Remove saved key</label>' +
    '<p class="ai-error" data-error role="alert"></p><div class="ai-actions"><button class="ai-primary" type="submit">Save connection</button></div></form>';
  document.body.append(dialog);
  const form = dialog.querySelector('form'), el = form.elements;
  let busy = false, discovery = 0;
  const find=dialog.querySelector('[data-find]'), modelStatus=dialog.querySelector('[data-model-status]');
  function clearDiscovery(){
    discovery++;
    dialog.querySelector('[data-model-options]').hidden=true;
    find.disabled=false;modelStatus.textContent='';
  }
  function resetFields() {
    const name = el.provider.value, profile = config.profiles[name];
    el.model.placeholder = samples[name];
    el.model.value = profile.model || '';
    el.endpoint.value = profile.endpoint || 'http://127.0.0.1:1234/v1';
    el.endpoint.required = name === 'local';
    el.endpoint.disabled = name !== 'local';
    dialog.querySelector('[data-endpoint]').hidden = name !== 'local';
    dialog.querySelector('[data-discovery]').hidden = name !== 'local';
    clearDiscovery();
    el.apiKey.value = ''; el.apiKey.disabled = false; el.removeKey.checked = false;
    el.apiKey.required = name !== 'local' && !profile.hasKey;
    el.apiKey.placeholder = profile.hasKey ? 'Saved key · enter a replacement' : name === 'local' ? 'Optional' : 'Paste API key';
    dialog.querySelector('[data-key-title]').textContent = name === 'local' ? 'Server API key' : 'API key';
    dialog.querySelector('[data-key-hint]').textContent = name === 'local' ? 'Your questions are sent directly to the model server on this PC.' : 'Protected with your Windows account. Your provider may bill for requests.';
    dialog.querySelector('[data-remove]').hidden = !profile.hasKey;
    dialog.querySelector('[data-error]').textContent = '';
  }
  el.provider.value = config.provider;
  el.provider.onchange = resetFields;
  resetFields();
  dialog.querySelector('.ai-close').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  el.removeKey.onchange = () => { el.apiKey.disabled = el.removeKey.checked; clearDiscovery(); };
  el.endpoint.oninput=el.apiKey.oninput=clearDiscovery;
  el.available.onchange=()=>{if(el.available.value)el.model.value=el.available.value;};
  find.onclick=async()=>{
    clearDiscovery();
    const id=discovery;
    if(!el.endpoint.reportValidity())return;
    find.disabled=true;
    modelStatus.textContent='Checking the local server…';
    try{
      const {models}=await client.request('POST','/api/ai/models',{endpoint:el.endpoint.value.trim(),apiKey:el.removeKey.checked?'':el.apiKey.value.trim(),ignoreSaved:el.removeKey.checked});
      if(id!==discovery || !dialog.isConnected)return;
      el.available.replaceChildren(new Option('Choose a model…',''),...models.map(model=>new Option(model,model)));
      dialog.querySelector('[data-model-options]').hidden=!models.length;
      if(models.includes(el.model.value))el.available.value=el.model.value;
      else if(models.length===1 && !el.model.value){el.available.value=el.model.value=models[0];}
      modelStatus.textContent=models.length ? (models.length===1?'1 model available':models.length+' models available') : 'No models loaded. Start a model or enter its ID.';
    }catch(e){if(id===discovery)modelStatus.textContent=e.message;}
    finally{if(id===discovery)find.disabled=false;}
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    const payload = { provider:el.provider.value,model:el.model.value.trim(),endpoint:el.endpoint.value.trim(),apiKey:el.apiKey.value.trim(),removeKey:el.removeKey.checked };
    try {
      const updated = await client.request('PUT','/api/ai/config',payload);
      onSaved(updated);
      dialog.close();
    } catch (e) { dialog.querySelector('[data-error]').textContent = e.message; }
    finally { busy = false;button.disabled = false; }
  };
  dialog.showModal();
  return dialog;
}

export function mountAssistant(container,{ client }) {
  const state = client.snapshot();
  const demo = !!state.demo;
  const desktop = state.platform === 'windows' && !demo;
  let config = null, working = false, live = true, insightKey = 'top', context, dialog;
  const page = document.createElement('div');
  page.className = 'ai-page';
  page.innerHTML = '<header class="ai-page-head"><div><h1>Ask AI</h1><p>Explore the patterns behind your spending.</p></div><label class="ai-period"><span>Period</span><select aria-label="Assistant period"><option value="month">Month to date</option><option value="year">Year to date</option><option value="all">All entries</option></select></label></header>' +
    '<section class="ai-insight"><div class="ai-insight-kicker">' + icon('leaf',18) + ' Ledger insight</div><h2 data-insight-title></h2><p data-insight-text></p>' +
    '<div class="ai-insight-tabs" role="group" aria-label="Choose insight"><button data-insight="top">Top category</button><button data-insight="flow">Cash flow</button><button data-insight="cut">Small cutbacks</button></div>' +
    '<label class="ai-cut-choice" hidden>Try a category<select aria-label="Cutback category"></select></label></section>' +
    (desktop ? '<div class="ai-columns"><section class="ai-card ai-compose"><div class="ai-card-head"><span class="ai-symbol">' + icon('assistant') + '</span><h2>Ask a question</h2></div>' +
    '<form data-ask><label for="ai-prompt">Your question</label><textarea id="ai-prompt" name="question" rows="4" maxlength="1500" placeholder="Where could I save a little each week?" required></textarea>' +
    '<div class="ai-prompts"><button type="button" data-prompt="Which of my spending categories should I look at first, and why?">Review my spending</button><button type="button" data-prompt="What small change could help me save more, based on these entries?">Find a small saving</button></div>' +
    '<div class="ai-send-row"><p data-destination></p><button type="submit" class="ai-primary" data-send>Connect a model</button></div><p class="ai-error" data-send-error role="alert"></p><p class="ai-status" data-status role="status"></p></form>' +
    '<div class="ai-answer" data-answer hidden><div class="ai-answer-label"></div><h3 data-question></h3><div data-answer-text></div></div></section>' +
    '<aside class="ai-card ai-context"><div class="ai-card-head"><span class="ai-symbol">' + icon('shield') + '</span><h2>Included with your question</h2></div>' +
    '<p>Category totals and income for the selected period.</p><label class="ai-check"><input type="checkbox" data-details> Individual transactions</label><small>Dates, descriptions and amounts · up to 60 recent entries</small>' +
    '<label class="ai-check"><input type="checkbox" data-plan> Saved planner assumptions</label><small>Balances, category budgets, contributions and growth settings</small>' +
    '<details><summary>Preview spending details</summary><pre data-preview></pre></details><button type="button" class="ai-secondary" data-settings>Provider settings</button></aside></div>' :
    '<section class="ai-card ai-mobile-note"><span class="ai-symbol">' + icon('assistant') + '</span><div>' +
    (demo ? '<h2>Connect your own model</h2><p>Exit the sample ledger and open Ask AI on Windows to connect Claude, OpenAI or a local model.</p>'
      : '<h2>Ask a model on Windows</h2><p>Open Ask AI in the Windows app to connect Claude, OpenAI or a local model and ask about your synced entries.</p>') + '</div></section>');
  container.replaceChildren(page);
  const $ = selector => page.querySelector(selector);
  if (demo) $('.ai-period select').value='all';
  function update() {
    const { entries, plan } = client.snapshot();
    context = spendingContext(entries,plan,{period:$('.ai-period select').value,details:!!$('[data-details]')?.checked,includePlan:!!$('[data-plan]')?.checked});
    const choose=$('.ai-cut-choice'), select=choose.querySelector('select');
    const chosen=select.value;
    const options=context.categories.map(c=>c.category);
    if(select.dataset.categories!==JSON.stringify(options)) {
      select.replaceChildren(new Option('Suggested habit',''),...options.map(c=>new Option(c,c)));
      select.value=options.includes(chosen)?chosen:'';
      select.dataset.categories=JSON.stringify(options);
    }
    choose.hidden=insightKey!=='cut'||!options.length;
    const insight = localInsight(context,insightKey,select.value);
    $('[data-insight-title]').textContent=insight.title;
    $('[data-insight-text]').textContent=insight.text;
    page.querySelectorAll('[data-insight]').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.insight === insightKey)));
    if (desktop) $('[data-preview]').textContent=previewText(context);
  }
  page.querySelectorAll('[data-insight]').forEach(b => b.onclick = () => { insightKey=b.dataset.insight;update(); });
  page.querySelectorAll('.ai-period select,[data-details],[data-plan]').forEach(el => el.onchange = update);
  $('.ai-cut-choice select').onchange=update;
  const unsubscribe = client.subscribe?.(update);
  update();
  function configure() {
    if (!config || working) return;
    dialog = openSettings(config,client,cfg => { if(live) {config=cfg;showDestination();$('[data-send-error]').textContent='';} });
  }
  function configured() {const p=config?.profiles?.[config.provider];return !!p?.model && (config.provider==='local' || p.hasKey);}
  function showDestination() {
    const ready = configured(), send=$('[data-send]');
    send.disabled = !config || working;
    send.formNoValidate = !ready;
    send.textContent = working ? 'Asking…' : ready ? (config.provider==='local' ? 'Ask local model' : 'Send to '+names[config.provider]) : 'Connect a model';
    $('[data-settings]').disabled=working || !config;
    $('[data-destination]').textContent = ready ? names[config.provider]+' · '+config.profiles[config.provider].model : 'Choose a provider to ask about your ledger.';
  }
  if (desktop) {
    showDestination();
    const loadConfig = async () => {
      try {config=await client.request('GET','/api/ai/config');if(live){showDestination();$('[data-send-error]').textContent='';}}
      catch(e) {if(live){$('[data-send-error]').textContent=e.message+' ';const retry=document.createElement('button');retry.type='button';retry.className='ai-link';retry.textContent='Retry connection';retry.onclick=loadConfig;$('[data-send-error]').append(retry);}}
    };
    loadConfig();
    $('[data-settings]').onclick=configure;
    page.querySelectorAll('[data-prompt]').forEach(b=>b.onclick=()=>{$('#ai-prompt').value=b.dataset.prompt;$('#ai-prompt').focus();});
    $('[data-ask]').onsubmit=async event=>{
      event.preventDefault();
      if(working||!config)return;
      if(!configured()) {configure();return;}
      const prompt=$('#ai-prompt').value.trim();
      if(!prompt){$('#ai-prompt').focus();return;}
      const selected=config.provider, profile=config.profiles[selected];
      working=true;showDestination();
      $('[data-send-error]').textContent='';
      $('[data-status]').textContent='Waiting for '+names[selected]+'…';
      try {
        const reply=await client.request('POST','/api/ai/ask',{provider:selected,model:profile.model,endpoint:profile.endpoint||'',question:prompt,context});
        if(!live)return;
        $('[data-answer]').hidden=false;
        $('[data-question]').textContent=prompt;
        $('.ai-answer-label').textContent='Answer from '+names[selected]+' · '+profile.model;
        renderAnswer($('[data-answer-text]'),reply.answer);
        $('[data-status]').textContent='Answer received.';
      }catch(e){if(live){$('[data-send-error]').textContent=e.message;$('[data-status]').textContent='';}}
      finally{working=false;if(live)showDestination();}
    };
  }
  return ()=>{live=false;unsubscribe?.();if(dialog?.isConnected)dialog.close();};
}

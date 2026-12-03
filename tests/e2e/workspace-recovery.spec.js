import { test, expect, ledgerState, capture } from './host.js';
import { attachAndroidShell } from './android-shell.js';

const entry = { id:'recovery-tree',kind:'expense',category:'groceries',label:'Orchard fruit',date:'2026-03-14',amountCents:1900 };
const button = (page,name) => page.getByRole('button',{name,exact:true});
const state = page => page.evaluate(async () => (await import('/client.js')).client.snapshot());
const sync = page => page.evaluate(async () => (await import('/client.js')).client.sync());
const connections = page => page.locator('nav').getByRole('link',{name:'Connections',exact:true}).filter({visible:true}).click();

async function desktop(page,host) {
  await page.goto(host.url);
  await expect.poll(async () => (await state(page)).status).toBe('synced');
  const pair=await page.evaluate(async () => {
    const {client}=await import('/client.js');
    await client.request('POST','/api/sync/enable',{});
    return client.request('GET','/api/pair');
  });
  await host.verifyListeners([new URL(host.origin).port,new URL(pair.url).port]);
  return pair;
}

async function withPairedPhone(browser,host,pair,use) {
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
  try {
    const bridge=await attachAndroidShell(context);
    const mobile=await context.newPage();
    await mobile.goto(host.origin);
    await expect.poll(async ()=>(await state(mobile)).status).toBe('local');
    await mobile.evaluate(async details=>(await import('/client.js')).client.pair(details),pair);
    await use(mobile,bridge);
  } finally { await context.close(); }
}

async function withPendingRestore(page,browser,host,check) {
  const pair=await desktop(page,host);
  await page.evaluate(async e=>{
    const {client}=await import('/client.js'); await client.saveEntry(e); await client.sync();
  },entry);
  await withPairedPhone(browser,host,pair,async (mobile,bridge)=>{
    const backup=await mobile.evaluate(async () => {
      const {client}=await import('/client.js');
      return (await import('/connections-data.js')).makeBackup(client.snapshot());
    });
    await page.evaluate(async id=>{
      const {client}=await import('/client.js'); await client.deleteEntry(id,1); await client.sync();
    },entry.id);
    await sync(mobile);
    expect((await state(mobile)).tombstones[entry.id]).toBe(2);
    bridge.setOnline(false);
    await connections(mobile);
    await mobile.locator('input[type=file].cx-file').setInputFiles({name:'Orchard backup.json', mimeType:'application/json',buffer:Buffer.from(JSON.stringify(backup))});
    await button(mobile.getByRole('dialog'),'Restore backup').click();
    await expect.poll(async ()=>(await state(mobile)).pending).toBeGreaterThan(0);
    await check(mobile,bridge);
  });
}

test('a restore receipt records the Windows decision after a later deletion conflict', async ({ page, browser, host }) => {
  await withPendingRestore(page,browser,host,async (mobile,bridge)=>{
    await page.evaluate(async e=>{
      const {client}=await import('/client.js');
      const restored=await client.request('PUT','/api/restore/'+e.id,{entry:e,baseVersion:2,mutationId:crypto.randomUUID()});
      await client.request('DELETE','/api/entries/'+e.id,{baseVersion:restored.version});
      await client.sync();
    },entry);
    bridge.setOnline(true);
    await sync(mobile);
    await expect.poll(async ()=>(await state(mobile)).conflicts.length).toBe(1);
    await button(mobile,'Compare').click();
    await button(mobile,'Use Windows version').click();
    await sync(mobile);
    await expect.poll(async ()=>(await state(mobile)).lastRestore?.keptWindows).toBe(1);
    await mobile.reload();
    const receipt=mobile.locator('.cx-restore-status');
    await expect(receipt).toContainText(/Windows version|kept Windows/i);
    await expect(receipt).not.toContainText(/1 transaction restored|Confirmed on Windows/i);
    expect((await state(mobile)).lastRestore.acknowledged).toBe(0);
    expect((await ledgerState(page)).entries).toHaveLength(0);
    await button(mobile,'View restore details').click();
    const decision=mobile.getByRole('dialog').getByRole('listitem').filter({hasText:entry.label});
    await expect(decision).toContainText('You kept the Windows version');
    await capture(mobile,'mobile-restore-decision');
  });
});

test('a restore which independently reaches the same record on Windows reports an identical record', async ({ page, browser, host }) => {
  await withPendingRestore(page,browser,host,async (mobile,bridge)=>{
    await page.evaluate(async e=>{
      const {client}=await import('/client.js');
      await client.request('PUT','/api/restore/'+e.id,{entry:e,baseVersion:2,mutationId:crypto.randomUUID()});
    },entry);
    bridge.setOnline(true);
    await sync(mobile);
    await expect.poll(async ()=>(await state(mobile)).lastRestore?.alreadyOnWindows).toBe(1);
    await mobile.reload();
    await expect(mobile.locator('.cx-restore-status')).toContainText('1 identical record was already on Windows.');
    const receipt=(await state(mobile)).lastRestore;
    expect(receipt.acknowledged).toBe(0);
    expect(receipt.keptWindows).toBe(0);
    await button(mobile,'View restore details').click();
    const decision=mobile.getByRole('dialog').getByRole('listitem').filter({hasText:entry.label});
    await expect(decision).toContainText('Already on Windows (identical)');
    expect((await ledgerState(page)).entries.map(e=>[e.label,e.amountCents,e.version])).toEqual([[entry.label,entry.amountCents,3]]);
  });
});

test('pending work from an earlier computer can be exported without applying it to a new ledger', async ({page,browser,host,secondHost})=>{
  const oldPair=await desktop(page,host);
  await page.evaluate(async e=>{
    const {client}=await import('/client.js'); await client.saveEntry(e); await client.sync();
  },entry);
  const newPC=await browser.newPage();
  try {
    const nextPair=await desktop(newPC,secondHost);
    expect(oldPair.fingerprint).not.toBe(nextPair.fingerprint);
    await withPairedPhone(browser,host,oldPair,async (mobile,bridge)=>{
      bridge.setOnline(false);
      await mobile.evaluate(async id=>{
        const {client}=await import('/client.js'), original=client.snapshot();
        await client.deleteEntry(id,original.entries.find(e=>e.id===id).version);
        await client.savePlan({...original.plan,monthlyIncomeCents:410000},original.planVersion);
      },entry.id);
      const before=await state(mobile);
      expect(before.pending).toBe(2);
      bridge.deliverPairIntent(nextPair);
      await connections(mobile);
      await expect(mobile.getByRole('dialog')).toContainText('This pairing has a new identity');
      expect((await state(mobile)).workspaceId).toBe(before.workspaceId);
      await button(mobile.getByRole('dialog'),'Export detailed recovery file').click();
      await expect.poll(()=>bridge.exports.length).toBe(1);
      await button(mobile,'Review new pairing').click();
      await button(mobile,'Unpair and continue').click();
      bridge.setOnline(true);
      await button(mobile,'Review connection').click();
      await button(mobile,'Pair and sync').click();
      await expect(mobile.getByRole('dialog')).toBeHidden();
      await mobile.reload();
      await expect.poll(async ()=>(await state(mobile)).status).toBe('synced');
      expect((await state(mobile)).workspaceId).not.toBe(before.workspaceId);
      await connections(mobile);
      const older=mobile.locator('.cx-card').filter({hasText:'Ledger recovery'});
      await older.getByRole('button',{name:'Open recovery options'}).last().click();
      const changes=mobile.getByRole('list',{name:'Waiting changes'});
      await expect(changes).toContainText('Delete '+entry.label);
      await expect(changes).toContainText('$19.00');
      await expect(changes).toContainText(entry.date);
      await expect(changes).toContainText('Update savings plan');
      await expect(changes).toContainText('4,100');
      await expect(button(mobile,'Export portable backup')).toBeVisible();
      await button(mobile,'Export detailed recovery file').click();
      await expect.poll(()=>bridge.exports.length).toBe(2);
      for (const file of bridge.exports) {
        const saved=JSON.parse(file.text);
        expect(saved.format).toBe('daymark-workspace-recovery');
        expect(saved.pendingOperations).toHaveLength(2);
        expect(saved.pendingOperations).toEqual(expect.arrayContaining([
          expect.objectContaining({operation:'delete',id:entry.id}),
          expect.objectContaining({operation:'plan',value:expect.objectContaining({monthlyIncomeCents:410000})})
        ]));
      }
      await capture(mobile,'mobile-workspace-recovery');
      expect((await ledgerState(newPC)).entries).toHaveLength(0);
      expect((await ledgerState(newPC)).plan.monthlyIncomeCents).toBe(0);
      expect((await ledgerState(page)).entries).toHaveLength(1);
    });
  } finally { await newPC.close(); }
});

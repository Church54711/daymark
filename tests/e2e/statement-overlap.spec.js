import { test, expect, ledgerState, capture } from './host.js';
import { attachAndroidShell } from './android-shell.js';
import { sampleEntries } from './sample.js';

const button = (root, name) => root.getByRole('button', { name, exact: true });
const checkbox = (root, name) => root.getByRole('checkbox', { name, exact: true });
const state = page => page.evaluate(async () => (await import('/client.js')).client.snapshot());

async function review(page, name, lines) {
  await button(page, 'Import statement').first().click();
  const csv = ['Date,Description,Amount,Transaction Type,Account ID,Transaction ID', ...lines].join('\r\n');
  await page.locator('input[type=file]').setInputFiles({
    name, mimeType: 'text/csv', buffer: Buffer.from(csv)
  });
  await button(page, 'Review transactions').click();
  await expect(page.getByRole('heading', { name: 'Review transactions' })).toBeVisible();
}

test('overlapping statements on a fresh phone preserve deletions and require a separate choice for uncertain matches', async ({ page, browser, host }) => {
  const date = sampleEntries()[0].date;
  const market = [date, 'Clover Market', '-12.34', 'Card payment', 'checking-01943', ''].join(',');
  const train = [date, 'Cedar Rail', '-44.44', 'Debit', 'checking-01943', 'bank-088'].join(',');
  const library = [date, 'Library sale', '-8.97', 'Debit', 'checking-01943', 'bank-099'].join(',');
  await page.goto(host.url);
  await expect.poll(async () => (await state(page)).status).toBe('synced');
  await review(page, 'Checking statement.csv', [market, train]);
  await expect(checkbox(page, 'Select Clover Market')).toBeChecked();
  await button(page, 'Add 2 transactions').click();
  await button(page, 'Done').click();
  await expect.poll(async () => (await ledgerState(page)).entries.length).toBe(2);
  const original = (await ledgerState(page)).entries;

  await page.locator('nav').getByRole('link', { name: 'Activity' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: /Clover Market/ }).click();
  await dialog.getByLabel('Description', { exact: true }).fill('Lunch from Clover');
  await button(dialog, 'Save changes').click();
  for (const label of ['Lunch from Clover', 'Cedar Rail']) {
    await page.getByRole('button', { name: new RegExp(label) }).click();
    await button(dialog, 'Delete entry').click();
    await button(dialog, 'Delete entry').click();
  }
  for (const row of original) {
    await expect.poll(async () => (await ledgerState(page)).tombstones[row.id]).toBeGreaterThan(1);
  }
  expect((await ledgerState(page)).entries).toHaveLength(0);
  const pair = await page.evaluate(async () => {
    const { client } = await import('/client.js');
    await client.request('POST', '/api/sync/enable', {});
    return client.request('GET', '/api/pair');
  });
  await host.verifyListeners([new URL(host.origin).port, new URL(pair.url).port]);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await attachAndroidShell(context);
    const mobile = await context.newPage();
    await mobile.goto(host.origin);
    await expect.poll(async () => (await state(mobile)).status).toBe('local');
    await mobile.evaluate(async pair => (await import('/client.js')).client.pair(pair), pair);
    expect((await state(mobile)).entries).toHaveLength(0);
    const overlap = [library, train, market];
    await review(mobile, 'Checking statement extended.csv', overlap);
    const possible = checkbox(mobile, 'Select Clover Market');
    const removed = checkbox(mobile, 'Select Cedar Rail');
    const fresh = checkbox(mobile, 'Select Library sale');
    await expect(removed).toBeDisabled();
    await expect(mobile.locator('.imp-row').filter({ hasText: 'Cedar Rail' })).toContainText('Previously removed');
    await expect(possible).toBeEnabled();
    await expect(mobile.locator('.imp-row').filter({ hasText: 'Clover Market' })).toContainText('May match a removed transaction');
    const bulk = checkbox(mobile, 'Select all unflagged');
    await bulk.uncheck();
    await bulk.check();
    await expect(fresh).toBeChecked();
    await expect(possible).not.toBeChecked();
    await expect(removed).not.toBeChecked();
    await capture(mobile, 'mobile-overlapping-statement');
    await button(mobile, 'Add 1 transaction').click();
    await button(mobile, 'Done').click();
    const amounts = async () => (await ledgerState(page)).entries.map(row => row.amountCents).sort((a,b) => a-b);
    await expect.poll(amounts).toEqual([897]);
    const spending=mobile.locator('.metric').filter({has:mobile.getByText('Spending',{exact:true})}).locator('strong');
    await expect(spending).toHaveText('$8.97');

    await mobile.reload();
    await expect.poll(async () => (await state(mobile)).status).toBe('synced');
    await review(mobile, 'Checking statement extended.csv', overlap);
    await expect(fresh).toBeDisabled();
    await expect(possible).not.toBeChecked();
    await expect(button(mobile, 'Add 0 transactions')).toBeDisabled();
    await possible.check();
    await button(mobile, 'Add 1 transaction').click();
    await button(mobile, 'Done').click();
    await expect.poll(amounts).toEqual([897,1234]);
    await expect(spending).toHaveText('$21.31');
    await review(mobile, 'Checking statement extended.csv', overlap);
    await expect(possible).toBeDisabled();
    await expect(button(mobile, 'Add 0 transactions')).toBeDisabled();
  } finally {
    await context.close();
  }
});

for (const includeSibling of [true,false]) {
  const resolution=includeSibling ? 'Add as separate purchase' : 'Skip this import';
  const route=includeSibling ? 'batch' : 'single';
  test('a late Windows deletion holds the '+route+' statement upload until the user chooses '+resolution,async ({page,browser,host})=>{
    const date=sampleEntries()[0].date;
    const market=[date,'Maple shop','-12.34','Debit','checking-7730',''].join(',');
    const sibling=[date,'Neighborhood books','-8.97','Debit','checking-7730','bank-324'].join(',');
    const navigate=(target,name)=>target.locator('nav').getByRole('link',{name,exact:true}).filter({visible:true}).click();
    await page.goto(host.url);
    await expect.poll(async ()=>(await state(page)).status).toBe('synced');
    const pair=await page.evaluate(async ()=>{
      const {client}=await import('/client.js');
      await client.request('POST','/api/sync/enable',{});
      return client.request('GET','/api/pair');
    });
    await host.verifyListeners([new URL(host.origin).port,new URL(pair.url).port]);
    const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
    let release;
    const paused=new Promise(resolve=>{release=resolve;});
    try {
      let armed=false, waitingWrite, initialPull, writeConfirmation;
      const isUpload=(method,path)=>includeSibling ? method==='POST' && path==='/api/import' : method==='PUT' && path.startsWith('/api/entries/');
      const bridge=await attachAndroidShell(context,{
        async beforeSend({method,path,data}) {
          if (armed && !waitingWrite && isUpload(method,path)) {
            waitingWrite=data;
            await paused;
          }
        },
        afterReceive({method,path,status,response}) {
          if (armed && !waitingWrite && path==='/api/state') initialPull=response;
          if (armed && waitingWrite && !writeConfirmation && isUpload(method,path)) writeConfirmation={status,response};
        }
      });
      const mobile=await context.newPage();
      await mobile.goto(host.origin);
      await expect.poll(async ()=>(await state(mobile)).status).toBe('local');
      await mobile.evaluate(async pair=>(await import('/client.js')).client.pair(pair),pair);
      bridge.setOnline(false);
      await review(page,'Short statement.csv',[market]);
      await button(page,'Add 1 transaction').click();
      await button(page,'Done').click();
      await expect.poll(async ()=>(await ledgerState(page)).entries.length).toBe(1);
      const original=(await ledgerState(page)).entries[0];
      expect((await state(mobile)).entries).toEqual([]);

      // Place the same weakly identified purchase on a different source row. The
      // single-write case uses an unchecked transfer to create a distinct file.
      const transfer=[date,'Own account','-5.00','Internal Transfer','checking-7730',''].join(',');
      const lines=[includeSibling?sibling:transfer,market];
      await review(mobile,'Long statement.csv',lines);
      await expect(checkbox(mobile,'Select Maple shop')).toBeChecked();
      const rowCount=includeSibling ? 2 : 1;
      await button(mobile,'Add '+rowCount+' transaction'+(includeSibling?'s':'')).click();
      await button(mobile,'Done').click();
      await expect.poll(async ()=>(await state(mobile)).lastImport?.queued).toBe(rowCount);
      const queued=await state(mobile);
      const candidate=queued.entries.find(e=>e.label==='Maple shop');
      expect(candidate.id).not.toBe(original.id);
      const receiptID=queued.lastImport.id;

      await navigate(page,'Activity');
      await page.getByRole('button',{name:/Maple shop/}).click();
      await button(page.getByRole('dialog'),'Delete entry').click();
      await navigate(mobile,'Connections');
      armed=true;
      bridge.setOnline(true);
      await button(mobile,'Sync now').click();
      await expect.poll(()=>Boolean(waitingWrite)).toBe(true);
      expect(initialPull.entries.map(e=>e.id)).toEqual([original.id]);
      expect(initialPull.tombstones[original.id]).toBeUndefined();
      expect((includeSibling?waitingWrite.entries:[waitingWrite.entry]).map(e=>e.id)).toContain(candidate.id);

      // The phone has already pulled. Commit the Windows deletion while the
      // exact native HTTP write is waiting, then deliver the original request.
      await button(page.getByRole('dialog'),'Delete entry').click();
      await expect.poll(async ()=>(await ledgerState(page)).tombstones[original.id]).toBe(2);
      release();
      await expect.poll(async ()=>(await state(mobile)).lastImport?.conflicts).toBe(1);
      if(includeSibling) {
        expect(writeConfirmation.response.receipts.find(item=>item.id===candidate.id).status).toBe(409);
      } else expect(writeConfirmation.status).toBe(409);
      const untouched=includeSibling ? ['Neighborhood books'] : [];
      const labels=async ()=>(await ledgerState(page)).entries.map(e=>e.label).sort();
      await expect.poll(labels).toEqual(untouched);
      await mobile.reload();
      const reviewButton=button(mobile,'Review import');
      await expect(reviewButton).toBeVisible();
      const held=await state(mobile);
      expect(held.lastImport).toMatchObject({id:receiptID,conflicts:1,saved:includeSibling?1:0});
      expect(held.entries.map(e=>e.label).sort()).toEqual(untouched);
      expect(held.conflicts[0]).toMatchObject({id:'entry:'+candidate.id,removalHold:true,local:{id:candidate.id}});
      expect(held.conflicts[0].removals).toEqual([{id:original.id,version:2}]);
      expect(held.conflicts[0].removalReview).toMatch(/^[a-f0-9]{64}$/);
      await reviewButton.click();
      const dialog=mobile.getByRole('dialog',{name:'Review statement match'});
      await expect(dialog).toContainText('Windows found a removed purchase with the same original statement details.');
      await expect(dialog).toContainText('Maple shop');
      await expect(dialog).toContainText('12.34');
      if(includeSibling) await capture(mobile,'mobile-review-statement-conflict');
      await button(dialog,resolution).click();
      await expect(dialog).toBeHidden();
      await expect.poll(async ()=>(await state(mobile)).conflicts.length).toBe(0);
      if(includeSibling) {
        await expect.poll(async ()=>(await state(mobile)).lastImport?.saved).toBe(2);
        const approved=(await ledgerState(page)).entries.find(e=>e.label==='Maple shop');
        expect(approved).toMatchObject({id:candidate.id,amountCents:1234,version:1});
        await navigate(mobile,'Overview');
        await button(mobile,'Import statement').first().click();
        await button(mobile,'Undo last import').click();
        await button(mobile,'Undo import').click();
        await expect.poll(async ()=>(await state(mobile)).lastImport?.undone).toBe(2);
      } else {
        await expect.poll(async ()=>(await state(mobile)).lastImport?.skipped).toBe(1);
        expect((await state(mobile)).lastImport.eligible).toBe(0);
      }
      expect((await state(mobile)).lastImport.id).toBe(receiptID);
      await expect.poll(labels).toEqual([]);
      expect((await ledgerState(page)).tombstones[original.id]).toBe(2);
    } finally {
      release();
      await context.close();
    }
  });
}

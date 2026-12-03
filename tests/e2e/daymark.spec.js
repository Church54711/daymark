import { test, expect, capture, ledgerState } from './host.js';
import { seedLedger, sampleEntries } from './sample.js';
import { attachAndroidShell } from './android-shell.js';
import { createServer } from 'node:http';
import { once } from 'node:events';

const button = (page, name) => page.getByRole('button', { name, exact: true }).filter({ visible: true });
const navigate = (page, name) => page.locator('nav').getByText(name, { exact: true }).filter({ visible: true }).click();
const snapshot = page => page.evaluate(async () => (await import('/client.js')).client.snapshot());
const sync = page => page.evaluate(async () => (await import('/client.js')).client.sync());

async function openLedger(page, url, status = 'synced') {
  await page.goto(url);
  await expect.poll(async () => (await snapshot(page)).status).toBe(status);
  await expect(page.getByRole('main')).toBeVisible();
}

async function expectFits(page) {
  const layout = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth
  }));
  expect(layout.content).toBeLessThanOrEqual(layout.viewport + 1);
}

async function addExpense(page, label, amount) {
  await button(page, 'Add entry').first().click();
  const form = page.getByRole('dialog');
  await form.getByLabel(/description|entry name|merchant|what was/i).first().fill(label);
  await form.getByLabel(/amount/i).first().fill(amount);
  await form.getByRole('button', { name: /save entry|add entry/i }).click();
  await expect(form).not.toBeVisible();
}

test('sample and real ledgers stay separate, and a transaction can be edited and reloaded', async ({ page, host }) => {
  await openLedger(page, host.url);
  await expect.poll(async () => (await ledgerState(page)).entries.length).toBe(0);
  await expect(button(page, 'Explore sample ledger')).toBeVisible();
  await expect(page.locator('.rail-footer b')).toHaveText('Your ledger');
  await capture(page, 'desktop-first-run', { fullPage: true });
  await button(page, 'Explore sample ledger').click();
  await expect(button(page, 'Exit sample')).toBeVisible();
  await expect(page.locator('.rail-footer b')).toHaveText('Sample ledger');
  await expect(page.locator('[data-edit]').first()).toBeVisible();
  expect((await ledgerState(page)).entries).toHaveLength(0);
  await button(page, 'Exit sample').click();
  await expect(page.locator('.rail-footer b')).toHaveText('Your ledger');
  await addExpense(page, 'QA neighborhood café', '6.75');
  await expect.poll(async () => (await ledgerState(page)).entries[0]?.amountCents).toBe(675);
  await navigate(page, 'Activity');
  await page.getByRole('button', { name: /QA neighborhood café/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/amount/i).fill('7.25');
  await dialog.getByRole('button', { name: /save/i }).click();
  await expect.poll(async () => (await ledgerState(page)).entries[0]?.amountCents).toBe(725);
  await page.reload();
  await navigate(page, 'Activity');
  await expect(page.getByRole('button', { name: /QA neighborhood café/ })).toContainText('7.25');
  await page.getByRole('button', { name: /QA neighborhood café/ }).click();
  await button(dialog, 'Delete entry').click();
  await button(dialog, 'Delete entry').click();
  await expect.poll(async () => (await ledgerState(page)).entries.length).toBe(0);
  await button(page, 'Undo').click();
  await expect.poll(async () => (await ledgerState(page)).entries.map(row => row.amountCents)).toEqual([725]);
});

test('month, year, savings and retirement use the real ledger and saved assumptions', async ({ page, host }) => {
  await openLedger(page, host.url);
  await seedLedger(page);
  await expect.poll(async () => (await ledgerState(page)).entries.length).toBe(sampleEntries().length);
  await expectFits(page);
  await capture(page, 'desktop-overview');
  await button(page, 'Year').click();
  await expect(page.getByRole('heading', { name: 'Yearly summary' })).toBeVisible();
  await capture(page, 'desktop-year');
  await button(page, 'Month').click();
  await button(page, 'Previous period').click();
  await expect(page.getByRole('heading', { name: 'No entries this month' })).toBeVisible();
  await button(page, 'Next period').click();
  await page.locator('.legend-row[data-category="housing"]').click();
  await expect(page.getByRole('dialog')).toContainText('Apartment rent');
  await button(page, 'Close dialog').click();
  await navigate(page, 'Planner');
  await expect(page.getByLabel('Current savings balance')).toHaveValue('4800');
  await page.getByLabel('Set aside').fill('25');
  await button(page, 'Save plan').click();
  await expect.poll(async () => (await ledgerState(page)).plan.cutCents).toBe(2500);
  await expectFits(page);
  await capture(page, 'desktop-planner');
  await button(page, 'Retirement').click();
  await page.getByLabel('Account type').selectOption('roth');
  await expect(page.getByLabel(/Employer.*monthly contribution/)).toBeHidden();
  await page.getByLabel('Annual return').fill('0');
  await page.getByLabel('Time to grow').fill('1');
  await expect(page.locator('.pl-big-amount')).toHaveText('$18,200');
  await button(page, 'Save plan').click();
  await expect.poll(async () => (await ledgerState(page)).plan.accountType).toBe('roth');
});

test('an unpaired mobile ledger survives refresh and syncs both ways after pairing', async ({ browser, page, host }) => {
  await openLedger(page, host.url);
  const desktopPort = new URL(host.origin).port;
  await host.verifyListeners([desktopPort]);
  await seedLedger(page);
  await navigate(page, 'Connections');
  await button(page, 'Enable phone sync').click();
  await button(page, 'Enable and pair').click();
  await expect(page.getByAltText('One-time Android pairing QR code')).toBeVisible();
  await page.getByText('Manual pairing details', { exact: true }).click();
  const url = await page.getByLabel('Computer address').inputValue();
  await host.verifyListeners([desktopPort, new URL(url).port]);
  const fingerprint = await page.getByLabel('Computer fingerprint').inputValue();
  const code = await page.getByLabel('One-time code').inputValue();
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await attachAndroidShell(phone);
    const mobile = await phone.newPage();
    await openLedger(mobile, host.origin, 'local');
    await addExpense(mobile, 'QA mobile milk tea', '4.95');
    await mobile.reload();
    await expect.poll(async () => (await snapshot(mobile)).entries.map(x => x.label)).toContain('QA mobile milk tea');
    await navigate(mobile, 'Connections');
    await button(mobile, 'Connect to Windows').click();
    const link = 'daymark://pair?' + new URLSearchParams({ url, fingerprint, code });
    await mobile.getByLabel('Pairing link').fill(link);
    await button(mobile, 'Review connection').click();
    await button(mobile, 'Pair and sync').click();
    await expect(mobile.getByRole('dialog')).toBeHidden();
    await expect.poll(async () => (await ledgerState(page)).entries.find(x => x.label === 'QA mobile milk tea')?.amountCents).toBe(495);
    await expect.poll(async () => (await snapshot(mobile)).entries.length).toBe(sampleEntries().length + 1);
    await navigate(mobile, 'Overview');
    await expectFits(mobile);
    await capture(mobile, 'mobile-overview');
    for (const width of [320, 768]) {
      await mobile.setViewportSize({ width, height: 844 });
      await expectFits(mobile);
    }
    await mobile.setViewportSize({ width: 390, height: 844 });
    await button(mobile, 'Add entry').first().click();
    const entryDialog = mobile.getByRole('dialog');
    const bounds = await entryDialog.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    await expect(button(entryDialog, 'Save entry')).toBeInViewport();
    await capture(mobile, 'mobile-entry');
    await button(entryDialog, 'Cancel').click();
    await navigate(mobile, 'Activity');
    await expectFits(mobile);
    await capture(mobile, 'mobile-activity');
    await navigate(mobile, 'Planner');
    await expectFits(mobile);
    await capture(mobile, 'mobile-planner');
    await sync(page);
    await expect(page.getByRole('dialog')).toBeHidden();
    await navigate(page, 'Activity');
    await expect(page.getByRole('button', { name: /QA mobile milk tea/ })).toBeVisible();
    await navigate(page, 'Connections');
    const listDevices = () => page.evaluate(async () => (await import('/client.js')).client.request('GET', '/api/devices'));
    const before = (await listDevices()).devices.map(item => item.id);
    await page.getByText('Windows host options', { exact: true }).click();
    await button(page, 'Turn off phone sync').click();
    await button(page.getByRole('dialog'), 'Turn off phone sync').click();
    await expect(button(page, 'Enable phone sync')).toBeVisible();
    await host.verifyListeners([desktopPort]);
    await navigate(mobile, 'Overview');
    await addExpense(mobile, 'QA waiting for Wi-Fi', '3.45');
    expect((await snapshot(mobile)).pending).toBeGreaterThan(0);
    await button(page, 'Enable phone sync').click();
    await button(page, 'Enable and pair').click();
    await page.getByText('Manual pairing details', { exact: true }).click();
    const updatedURL = await page.getByLabel('Computer address').inputValue();
    expect(updatedURL).not.toBe(url);
    await expect(page.getByLabel('Computer fingerprint')).toHaveValue(fingerprint);
    await host.verifyListeners([desktopPort, new URL(updatedURL).port]);
    await navigate(mobile, 'Connections');
    await button(mobile, 'Update computer address').click();
    await mobile.getByLabel('New computer address').fill(updatedURL);
    await button(mobile, 'Verify address').click();
    await button(mobile, 'Update address').click();
    await expect(mobile.getByRole('dialog')).toBeHidden();
    await expect.poll(async () => (await ledgerState(page)).entries.find(row => row.label === 'QA waiting for Wi-Fi')?.amountCents).toBe(345);
    expect((await listDevices()).devices.map(item => item.id)).toEqual(before);
  } finally {
    await phone.close();
  }
});

test('CSV preview, duplicate checks and undo protect subsequent edits across reloads', async ({ page, host }) => {
  await openLedger(page, host.url);
  const date = sampleEntries()[0].date;
  const csv = {
    name: 'Checking statement.csv', mimeType: 'text/csv',
    buffer: Buffer.from('Date,Description,Amount,Transaction Type\r\n' +
      date + ',"Tiny tea, north",-5.75,Debit\r\n' + date + ',Weekend pay,220.00,Credit\r\n' +
      date + ',ACH ONLINE,-50.00,Internal Transfer\r\n')
  };
  const preview = async () => {
    await button(page, 'Import statement').first().click();
    await page.locator('input[type=file]').setInputFiles(csv);
    await button(page, 'Review transactions').click();
    await expect(page.getByRole('heading', { name: 'Review transactions' })).toBeVisible();
  };
  await preview();
  expect((await ledgerState(page)).entries).toHaveLength(0);
  const bulk = page.getByRole('checkbox', { name: 'Select all unflagged' });
  await bulk.uncheck();
  await bulk.check();
  await expect(page.getByRole('checkbox', {name: 'Select ACH ONLINE'})).not.toBeChecked();
  await expect(page.locator('.imp-row').filter({hasText:'ACH ONLINE'})).toContainText('Possible transfer');
  await button(page, 'Edit Tiny tea, north').click();
  await page.getByRole('dialog').getByRole('combobox', { name: /^Category/ }).selectOption('coffee');
  await button(page, 'Apply edits').click();
  await capture(page, 'desktop-import');
  await button(page, 'Add 2 transactions').click();
  await expect(page.getByRole('heading', { name: '2 transactions added' })).toBeVisible();
  await button(page, 'Done').click();
  await expect.poll(async () => (await ledgerState(page)).entries.length).toBe(2);
  const entries = (await ledgerState(page)).entries;
  expect(entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ label: 'Tiny tea, north', kind: 'expense', category: 'coffee', amountCents: 575 }),
    expect.objectContaining({ label: 'Weekend pay', kind: 'income', amountCents: 22000 })
  ]));
  await preview();
  await expect(button(page, 'Add 0 transactions')).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: 'Select Tiny tea, north' })).toBeDisabled();
  await button(page, 'Close dialog').click();
  await navigate(page, 'Activity');
  await page.getByRole('button', { name: /Tiny tea, north/ }).click();
  const edit = page.getByRole('dialog');
  await edit.getByLabel('Description', { exact: true }).fill('Tiny tea, corrected');
  await button(edit, 'Save changes').click();
  await expect.poll(async () => (await ledgerState(page)).entries.some(row => row.label === 'Tiny tea, corrected')).toBeTruthy();
  await page.reload();
  await navigate(page, 'Overview');
  await button(page, 'Import statement').first().click();
  await button(page, 'Undo last import').click();
  await button(page, 'Undo import').click();
  await expect.poll(async () => (await ledgerState(page)).entries.map(row => row.label)).toEqual(['Tiny tea, corrected']);
  if (await page.getByRole('dialog').isVisible()) await button(page, 'Close dialog').click();
  await preview();
  await expect(page.getByRole('checkbox', { name: 'Select Tiny tea, north' })).toBeDisabled();
  await button(page, 'Add 1 transaction').click();
  await expect.poll(async () => (await ledgerState(page)).entries.map(row => row.label).sort()).toEqual(['Tiny tea, corrected', 'Weekend pay']);
  await button(page,'Done').click();
  await page.evaluate(async () => {
    const {client}=await import('/client.js'), row=client.snapshot().entries.find(e=>e.label==='Weekend pay');
    await client.deleteEntry(row.id,row.version); await client.sync();
  });
  await preview();
  await expect(page.locator('.imp-row').filter({hasText:'Weekend pay'})).toContainText('Previously removed');
  await expect(page.getByRole('checkbox',{name:'Select Weekend pay'})).toBeDisabled();
  await expect(button(page,'Add 0 transactions')).toBeDisabled();
});

test('an OFX XFER code excludes a neutral transfer from bulk selection',async({page,host})=>{
  await openLedger(page,host.url);
  const ofx='<OFX><STMTRS><CURDEF>USD</CURDEF><BANKACCTFROM><ACCTID>FICTITIOUS</ACCTID></BANKACCTFROM><BANKTRANLIST>'+
    '<STMTTRN><TRNTYPE>XFER</TRNTYPE><DTPOSTED>20260304000000</DTPOSTED><TRNAMT>-15.00</TRNAMT><FITID>x1</FITID><NAME>ACH ONLINE</NAME></STMTTRN>'+
    '<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20260305000000</DTPOSTED><TRNAMT>-25.00</TRNAMT><FITID>x2</FITID><NAME>Corner grocery</NAME></STMTTRN>'+
    '</BANKTRANLIST></STMTRS></OFX>';
  await button(page,'Import statement').first().click();
  await page.locator('input[type=file]').setInputFiles({name:'Fictional.ofx',mimeType:'application/x-ofx',buffer:Buffer.from(ofx)});
  await expect(page.getByRole('checkbox',{name:'Select ACH ONLINE'})).not.toBeChecked();
  await expect(page.locator('.imp-row').filter({hasText:'ACH ONLINE'})).toContainText('Possible transfer');
  await button(page,'Add 1 transaction').click();
  await expect.poll(async ()=>(await ledgerState(page)).entries.map(e=>e.label)).toEqual(['Corner grocery']);
});

test('a text-based PDF is read locally through the bundled PDF worker', async ({ browser, page, host }) => {
  const source = await browser.newPage();
  let pdf;
  try {
    await source.setContent('<h1>Example statement</h1><p>06/18/2026 Clover Market -18.60</p>');
    pdf = await source.pdf();
  } finally {
    await source.close();
  }
  await openLedger(page, host.url);
  await button(page, 'Import statement').first().click();
  await page.locator('input[type=file]').setInputFiles({ name: 'Statement.pdf', mimeType: 'application/pdf', buffer: pdf });
  await expect(page.getByRole('heading', { name: 'Check the PDF layout' })).toBeVisible();
  await button(page, 'Review transactions').click();
  await expect(page.getByRole('checkbox', { name: 'Select Clover Market' })).toBeChecked();
  await button(page, 'Add 1 transaction').click();
  await expect.poll(async () => (await ledgerState(page)).entries[0]?.amountCents).toBe(1860);
});

test('a local AI connection sends only the context selected for each question', async ({ page, host }) => {
  const requests = [];
  const answer = '**Housing** was your largest expense at $1,250.\n\n- Groceries came to $217.51.\n- Coffee and tea came to $11.65.';
  const server = createServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.end(JSON.stringify({data:[{id:'test-local-model'}]}));
      return;
    }
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ path: req.url, body: JSON.parse(text) });
    const content = requests.length === 1 ? answer + '\n\n<em>Example label</em>' : answer;
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await openLedger(page, host.url);
    await seedLedger(page);
    await navigate(page, 'Ask AI');
    await button(page, 'Provider settings').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Server URL', { exact: false }).fill('http://127.0.0.1:' + server.address().port + '/v1');
    await button(dialog, 'Find models').click();
    await expect(dialog.getByLabel('Model ID')).toHaveValue('test-local-model');
    await button(dialog, 'Save connection').click();
    await expect(dialog).toBeHidden();
    expect(requests).toHaveLength(0);
    await page.getByLabel('Your question').fill('Where did my money go?');
    await button(page, 'Ask local model').click();
    await expect(page.locator('.ai-answer strong')).toHaveText('Housing');
    await expect(page.locator('.ai-answer li')).toHaveCount(2);
    await expect(page.locator('.ai-answer')).toContainText('<em>Example label</em>');
    await expect(page.locator('.ai-answer em')).toHaveCount(0);
    expect(requests[0].path).toBe('/v1/chat/completions');
    expect(JSON.stringify(requests[0].body)).not.toContain('Jasmine milk tea');
    await page.getByLabel('Individual transactions').check();
    await button(page, 'Ask local model').click();
    await expect.poll(() => requests.length).toBe(2);
    expect(JSON.stringify(requests[1].body)).toContain('Jasmine milk tea');
    await expect(page.locator('.ai-answer')).not.toContainText('Example label');
    await capture(page, 'desktop-assistant', { fullPage: true });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

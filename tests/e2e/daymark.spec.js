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
  await capture(page, 'desktop-first-run', { fullPage: true });
  await button(page, 'Explore sample ledger').click();
  await expect(button(page, 'Exit sample')).toBeVisible();
  await expect(page.locator('[data-edit]').first()).toBeVisible();
  expect((await ledgerState(page)).entries).toHaveLength(0);
  await button(page, 'Exit sample').click();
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
  } finally {
    await phone.close();
  }
});

test('CSV preview allows corrections, then identifies duplicate rows on reimport', async ({ page, host }) => {
  await openLedger(page, host.url);
  const date = sampleEntries()[0].date;
  const csv = {
    name: 'Checking statement.csv', mimeType: 'text/csv',
    buffer: Buffer.from('Date,Description,Amount\r\n' +
      date + ',"Tiny tea, north",-5.75\r\n' + date + ',Weekend pay,220.00\r\n')
  };
  const preview = async () => {
    await button(page, 'Import statement').first().click();
    await page.locator('input[type=file]').setInputFiles(csv);
    await button(page, 'Review transactions').click();
    await expect(page.getByRole('heading', { name: 'Review transactions' })).toBeVisible();
  };
  await preview();
  expect((await ledgerState(page)).entries).toHaveLength(0);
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
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ path: req.url, body: JSON.parse(text) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Example answer from a test model.' } }] }));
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
    await dialog.getByLabel('Model ID').fill('test-local-model');
    await button(dialog, 'Save connection').click();
    await expect(dialog).toBeHidden();
    expect(requests).toHaveLength(0);
    await page.getByLabel('Your question').fill('Where did my money go?');
    await button(page, 'Ask local model').click();
    await expect(page.getByText('Example answer from a test model.')).toBeVisible();
    expect(requests[0].path).toBe('/v1/chat/completions');
    expect(JSON.stringify(requests[0].body)).not.toContain('Jasmine milk tea');
    await page.getByLabel('Individual transactions').check();
    await button(page, 'Ask local model').click();
    await expect.poll(() => requests.length).toBe(2);
    expect(JSON.stringify(requests[1].body)).toContain('Jasmine milk tea');
    await capture(page, 'desktop-assistant');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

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

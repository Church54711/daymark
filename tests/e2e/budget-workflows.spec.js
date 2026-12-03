import { test, expect, capture, ledgerState } from './host.js';
import { sampleEntries, seedLedger } from './sample.js';
import { attachAndroidShell } from './android-shell.js';

const button = (root, name) => root.getByRole('button', { name, exact: true });
const navigate = (page, name) => page.locator('nav').getByRole('link', { name, exact: true }).filter({ visible: true }).click();

async function withMobileLedger(browser, host, entries, plan, use) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: 'America/Chicago'
  });
  try {
    await attachAndroidShell(context);
    const mobile = await context.newPage();
    await mobile.goto(host.origin);
    await expect(button(mobile, 'Explore sample ledger')).toBeVisible();
    await seedLedger(mobile, entries, plan);
    await use(mobile);
  } finally {
    await context.close();
  }
}

function historicalEntries(year) {
  const groceries = [28210, 31425, 34750, 28875, 39250, 31100, 34840, 41560, 36840, 39910, 46980, 48225];
  const dining = [10625, 12500, 11750, 9850, 13750, 15800, 12450, 14000, 19500, 11850, 17980, 25650];
  const rows = [];
  for (let month = 0; month < 12; month++) {
    for (const [category, label, cents, day] of [
      ['housing', 'Apartment rent', 95000, 1], ['income', 'Pay deposit', 287500, 2],
      ['groceries', 'Neighborhood market', groceries[month], 8], ['dining', 'Weekend dinner', dining[month], 19],
      ...(month === 6 ? [['travel', 'Summer rail trip', 55500, 22]] : [])
    ]) {
      rows.push({
        id: 'qa-historical-' + month + '-' + category, label, category, amountCents: cents,
        date: [year, String(month + 1).padStart(2, '0'), String(day).padStart(2, '0')].join('-'),
        kind: category === 'income' ? 'income' : 'expense'
      });
    }
  }
  return rows;
}

test('year spending shows twelve months, and a month opens the matching entries', async ({ page, browser, host }) => {
  await page.goto(host.url);
  await expect(button(page, 'Explore sample ledger')).toBeVisible();
  const year = Number(sampleEntries()[0].date.slice(0, 4)) - 1;
  await seedLedger(page, historicalEntries(year));
  await button(page, 'Year').click();
  await button(page, 'Previous period').click();
  const chart = page.locator('.annual-panel');
  await expect(chart.getByRole('button')).toHaveCount(12);
  const july = chart.getByRole('button', { name: new RegExp('July ' + year) });
  await expect(july).toHaveAccessibleName(/\$1,977\.90 spent/);
  await expect(july.locator('small')).toHaveText('$1.98K');
  await expect(chart).toContainText('July');
  await capture(page, 'desktop-annual-spending', { fullPage: true });
  await withMobileLedger(browser, host, historicalEntries(year), {}, async mobile => {
    await button(mobile, 'Year').click();
    await button(mobile, 'Previous period').click();
    await mobile.locator('.annual-panel').scrollIntoViewIfNeeded();
    const months=mobile.locator('.annual-month');
    const positions=await months.evaluateAll(items=>items.map(item=>item.offsetTop));
    expect(new Set(positions).size).toBe(2);
    await expect(months.nth(6).locator('small')).toBeVisible();
    await capture(mobile, 'mobile-annual-spending');
    expect(await mobile.locator('html').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await mobile.locator('.annual-panel').getByRole('button', { name: new RegExp('July ' + year) }).click();
    await button(mobile, 'Without housing').click();
    await expect(mobile.locator('.legend-row[data-category="travel"] small')).toBeVisible();
    await mobile.locator('.spend-panel').scrollIntoViewIfNeeded();
    await capture(mobile, 'mobile-spending-breakdown');
  });
  await july.click();
  await expect(page.getByText('July ' + year, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Summer rail trip/ })).toBeVisible();
  await expect(page.locator('.legend-row[data-category="housing"] small')).toHaveText('48%');
  await button(page, 'Without housing').click();
  await expect(page.locator('.donut-center strong')).toHaveText('$1,027.90');
  const share = page.locator('.legend-row[data-category="travel"] small');
  await expect(share).toHaveText('54%');
  await expect(share).toBeVisible();
});

test('monthly category limits persist and react to the selected month', async ({ page, browser, host }) => {
  await page.goto(host.url);
  await expect(button(page, 'Explore sample ledger')).toBeVisible();
  await seedLedger(page);
  await navigate(page, 'Planner');
  await button(page, 'Monthly budgets').click();
  const category = page.getByRole('combobox', { name: 'Category', exact: true });
  const limit = page.getByLabel('Monthly limit');
  await expect(category).toHaveValue('');
  await expect(limit).toBeEmpty();
  await expect(button(page,'Set target')).toBeVisible();
  for (const [key, amount] of [['coffee','10'], ['groceries','300'], ['dining','125']]) {
    await category.selectOption(key);
    await limit.fill(amount);
    await button(page, 'Set target').click();
    await expect.poll(async () => (await ledgerState(page)).plan.monthlyLimits?.[key]).toBe(Number(amount) * 100);
  }
  await expect(page.getByText('$1.65 over', { exact: true })).toBeVisible();
  await capture(page, 'desktop-monthly-budgets');
  const {plan} = await ledgerState(page);
  await navigate(page, 'Overview');
  const target = page.getByRole('progressbar', {name: 'Coffee & tea monthly target'});
  await expect(target).toHaveAttribute('aria-valuetext', '$11.65 of $10.00');
  await page.locator('.spend-panel').scrollIntoViewIfNeeded();
  await capture(page, 'desktop-budget-glance');
  await button(page, 'View monthly targets').click();
  await expect(page.getByRole('heading', {name: 'Monthly spending targets'})).toBeVisible();
  await withMobileLedger(browser, host, sampleEntries(), plan, async mobile => {
    await expect(mobile.locator('.budget-glance')).toContainText('$1.65 over target');
    await mobile.locator('.budget-glance').evaluate(el => el.scrollIntoView({block:'center'}));
    await expect(button(mobile, 'View monthly targets')).toBeInViewport();
    await capture(mobile, 'mobile-budget-glance');
    await button(mobile, 'View monthly targets').click();
    await expect(mobile.getByText('$1.65 over', {exact:true})).toBeVisible();
    await capture(mobile, 'mobile-monthly-budgets');
    expect(await mobile.locator('html').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await button(mobile, 'Year-end savings').click();
    await mobile.getByLabel('Set aside').scrollIntoViewIfNeeded();
    await mobile.getByLabel('Set aside').fill('35');
    await expect(mobile.locator('.pl-live-estimate')).toBeInViewport();
    await capture(mobile, 'mobile-planner-live');
  });
  const picker = page.getByLabel('Budget month');
  const [year, month] = (await picker.inputValue()).split('-').map(Number);
  const prior = month > 1 ? [year,month-1] : [year-1,12];
  await picker.fill(prior[0] + '-' + String(prior[1]).padStart(2,'0'));
  await expect(page.getByRole('button', { name: /Edit Groceries target/i })).toBeVisible();
  await expect(page.getByText('$10.00 left', { exact: true })).toBeVisible();
  await button(page,'Edit Groceries target').click();
  await expect(page.getByRole('heading',{name:'Edit category target'})).toBeVisible();
  await expect(limit).toHaveValue('300');
  await limit.fill('315');
  await button(page,'Update target').click();
  await expect.poll(async ()=>(await ledgerState(page)).plan.monthlyLimits.groceries).toBe(31500);
  await category.selectOption({label:'Create a category…'});
  await page.getByLabel('New category name').fill('coffee & TEA');
  await limit.fill('80');
  await button(page,'Set target').click();
  await expect(page.getByRole('alert').filter({hasText:'Choose the existing target to edit it.'})).toBeVisible();
  expect((await ledgerState(page)).plan.monthlyLimits.coffee).toBe(1000);
});

test('an archived forecast clearly identifies its year and can be updated from Overview',async ({page,host})=>{
  await page.goto(host.url);
  await expect(button(page,'Explore sample ledger')).toBeVisible();
  const year=Number(sampleEntries()[0].date.slice(0,4));
  const oldDate=(year-1)+'-08-01';
  await seedLedger(page,sampleEntries(),{savingsStartDate:oldDate});
  await expect(page.locator('.hero')).toContainText('Previous year’s forecast');
  await expect(page.locator('.hero')).toContainText('December 31, '+(year-1));
  await button(page,'Update forecast').click();
  await expect(page.getByLabel('Balance as of')).toHaveValue(oldDate);
  await page.getByLabel('Balance as of').fill(year+'-01-01');
  await button(page,'Save plan').click();
  await expect.poll(async ()=>(await ledgerState(page)).plan.savingsStartDate).toBe(year+'-01-01');
  await navigate(page,'Overview');
  await expect(page.locator('.hero')).toContainText('Year-end outlook');
  await expect(page.locator('.hero')).toContainText('December 31, '+year);
});

test('a new expense category is available for reuse, filtering and budgeting', async ({ page, host }) => {
  await page.goto(host.url);
  await expect(button(page, 'Explore sample ledger')).toBeVisible();
  await button(page, 'Add entry').click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('Amount', {exact: true}).fill('14.25');
  await editor.getByLabel('Description', {exact: true}).fill('Watercolor paper');
  await editor.getByRole('combobox', {name: 'Category'}).selectOption({label:'Create category…'});
  await editor.getByLabel('New category name').fill('Art supplies');
  await button(editor,'Save entry').click();
  await expect.poll(async () => (await ledgerState(page)).entries[0]?.category).toBe('Art supplies');
  await page.reload();
  await button(page,'Add entry').click();
  await editor.getByRole('combobox',{name:'Category'}).selectOption('Art supplies');
  await button(editor,'Cancel').click();
  await navigate(page,'Activity');
  await page.getByLabel('Filter by category').selectOption('Art supplies');
  await expect(page.getByRole('button',{name:/Watercolor paper/})).toContainText('Art supplies');
  await navigate(page,'Planner');
  await button(page,'Monthly budgets').click();
  await page.getByRole('combobox',{name:'Category',exact:true}).selectOption('Art supplies');
  await page.getByLabel('Monthly limit').fill('50');
  await button(page,'Set target').click();
  await expect(page.getByText('$35.75 left', {exact:true})).toBeVisible();
});

test('monthly regulars record an approved amount once and handle a short month', async ({ page, host }) => {
  await page.goto(host.url);
  await expect(button(page, 'Explore sample ledger')).toBeVisible();
  await navigate(page, 'Activity');
  await page.getByRole('button',{name:/Monthly regulars/}).click();
  await button(page,'Add regular entry').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Description').fill('Neighborhood studio');
  await dialog.getByLabel('Amount ($)').fill('60');
  await dialog.getByRole('combobox', {name:'Category'}).selectOption('fun');
  await dialog.getByLabel('Day of month').fill('31');
  await dialog.getByLabel('Starting month').fill('2024-02');
  await button(page,'Save regular entry').click();
  await expect.poll(async () => (await ledgerState(page)).plan.recurringEntries?.length).toBe(1);
  expect((await ledgerState(page)).entries).toHaveLength(0);
  await dialog.getByLabel('Regular entries month').fill('2024-02');
  await expect(dialog).toContainText('2024-02-29');
  await button(dialog,'Record').click();
  await expect(dialog.getByText('Recorded', {exact:true})).toBeVisible();
  await expect(button(dialog,'Record')).toHaveCount(0);
  await page.reload();
  await page.getByRole('button',{name:/Monthly regulars/}).click();
  await dialog.getByLabel('Regular entries month').fill('2024-02');
  await expect(dialog.getByText('Recorded', {exact:true})).toBeVisible();
  await dialog.getByLabel('Regular entries month').fill('2024-03');
  await button(dialog,'Record').click();
  await expect.poll(async () => (await ledgerState(page)).entries.map(row=>row.date).sort()).toEqual(['2024-02-29','2024-03-31']);
});

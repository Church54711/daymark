// Fictional records used only in a fresh temporary test ledger.
export function sampleEntries(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const component = name => parts.find(part => part.type === name).value;
  const year = component('year');
  const month = component('month');
  const today = Number(component('day'));
  const rows = [
    ['Apartment rent', 'housing', 125000, 1],
    ['Neighborhood market', 'groceries', 8219, 1],
    ['City transit pass', 'transport', 5500, 2],
    ['Pay deposit', 'income', 287500, 2],
    ['Jasmine milk tea', 'coffee', 625, 3],
    ['Dinner at Marigold', 'dining', 3840, 5],
    ['Weekly groceries', 'groceries', 9642, 7],
    ['Bookshop', 'shopping', 2490, 9],
    ['Home internet', 'bills', 6499, 11],
    ['Concert tickets', 'fun', 5400, 13],
    ['Oat latte', 'coffee', 540, 15],
    ['Farmers market', 'groceries', 3890, 17]
  ];
  return rows.map(([label, category, amountCents, day], i) => ({
    id: 'qa-' + i,
    kind: category === 'income' ? 'income' : 'expense',
    label, category, amountCents,
    date: [year, month, String(Math.min(today, day)).padStart(2, '0')].join('-')
  }));
}

export async function seedLedger(page, entries = sampleEntries(), planOverrides = {}) {
  await page.evaluate(async ({entries, planOverrides}) => {
    const { client } = await import('/client.js');
    for (const entry of entries) await client.saveEntry(entry);
    const { plan, planVersion } = client.snapshot();
    await client.savePlan({
      ...plan, startingCents: 480000, monthlyIncomeCents: 460000,
      monthlyExpenseCents: 325000, cutCents: 1200, cutFrequency: 'week',
      retirementCents: 1550000, contributionCents: 22500, matchCents: 10000,
      annualRate: 5, years: 20, ...planOverrides
    }, planVersion);
    await client.sync();
  }, {entries, planOverrides});
}

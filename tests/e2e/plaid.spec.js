import {test,expect,ledgerState,capture} from './host.js';

test('optional Plaid review imports checked rows once and preserves imported entries on disconnect', async ({page,host})=>{
  let connected=false, configured=false, started=false, removed=false;
  const rows=[
    {id:'plaid-grocer',date:'2026-01-07',amountCents:1904,kind:'expense',category:'groceries',label:'Corner grocer'},
    {id:'plaid-payroll',date:'2026-01-07',amountCents:12345,kind:'income',category:'income',label:'Pay deposit'},
    {id:'plaid-transfer',date:'2026-01-08',amountCents:1933,kind:'expense',category:'other',label:'Card payment',transfer:true},
    {id:'plaid-cashback',date:'2026-01-09',amountCents:500,kind:'income',category:'income',label:'Credit adjustment',reviewCredit:true},
    {id:'plaid-match',date:'2026-01-10',amountCents:425,kind:'expense',category:'coffee',label:'Coffee receipt'},
    {id:'plaid-stationery',date:'2026-01-12',amountCents:1234,kind:'expense',category:'shopping',label:'School supplies'},
  ];
  const summary=()=>({configured,connected,linkPending:started,environment:'sandbox',institution:connected?'Fictional Bank':''});
  await page.route('**/api/plaid/**',async route=>{
    const req=route.request(),path=new URL(req.url()).pathname.split('/api/plaid/')[1];let value;
    if(path==='config' && req.method()==='GET')value=summary();
    else if(path==='config' && req.method()==='PUT'){configured=true;value=summary();}
    else if(path==='link/start'){started=true;value={url:'https://secure.plaid.com/hl/example-test'};}
    else if(path==='link/finish'){connected=true;started=false;value=summary();}
    else if(path==='transactions'){value={rows,skipped:1};}
    else if(path==='disconnect'){removed=true;connected=false;value=summary();}
    else throw Error('Unexpected Plaid request: '+path);
    await route.fulfill({json:value});
  });
  await page.goto(host.url);
  await expect.poll(()=>page.evaluate(async()=>(await import('/client.js')).client.snapshot().status)).toBe('synced');
  await page.evaluate(async()=>{
    const {client}=await import('/client.js');
    await client.saveEntry({kind:'expense',category:'coffee',label:'Existing espresso',date:'2026-01-10',amountCents:425});
    await client.sync();
    const previous={id:'imp-previous-stationery',date:'2026-01-12',amountCents:1234,kind:'expense',category:'shopping',label:'School supplies'};
    await client.importEntries([previous],{name:'Checking statement.csv'});
    await client.sync();
    await client.deleteEntry(previous.id,client.snapshot().entries.find(row=>row.id===previous.id).version);
    await client.sync();
  });
  await page.locator('nav').getByText('Connections',{exact:true}).filter({visible:true}).click();
  const click=label=>page.getByRole('button',{name:label,exact:true}).filter({visible:true}).click();
  await click('Set up Plaid');await page.getByLabel('Client ID',{exact:true}).fill('fictional-app-id');
  await page.getByLabel('Secret',{exact:true}).fill('fictional-app-secret');await click('Save credentials');
  await click('Connect an institution');
  await expect(page.getByRole('link',{name:'Open Plaid sign-in'})).toHaveAttribute('href','https://secure.plaid.com/hl/example-test');
  await click('I finished sign-in');await click('Review bank transactions');
  await page.getByLabel('From',{exact:true}).fill('2026-01-01');await page.getByLabel('Through',{exact:true}).fill('2026-01-31');
  await click('Preview transactions');
  for (const name of ['Card payment','Credit adjustment','Coffee receipt'])await expect(page.getByRole('checkbox',{name:'Import '+name})).not.toBeChecked();
  const priorRemoval=page.getByRole('checkbox',{name:'Import School supplies'});
  await expect(priorRemoval).toBeEnabled();
  await expect(priorRemoval).not.toBeChecked();
  await expect(page.getByText(/Matches a previously removed transaction/)).toBeVisible();
  await expect(page.getByText(/Possible match · Existing espresso/)).toBeVisible();
  const category=page.getByRole('combobox',{name:'Category for Corner grocer'});
  await expect(category).toBeVisible();
  await category.fill('Picnic');
  await category.press('Tab');
  await capture(page,'desktop-bank-review');
  await click('Import selected');
  await expect.poll(async()=>(await ledgerState(page)).entries.length).toBe(3);
  expect((await ledgerState(page)).entries.find(row=>row.label==='Corner grocer').category.toLowerCase()).toContain('picnic');
  await click('Review bank transactions');await click('Preview transactions');
  await expect(page.getByRole('checkbox',{name:'Import Corner grocer'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Import selected'})).toBeDisabled();
  await click('Close');await click('Review import receipt');
  await expect(page.getByRole('dialog')).toContainText('Fictional Bank');
  await expect(page.getByRole('button',{name:'Undo last import'})).toBeVisible();
  await click('Close dialog');
  await page.evaluate(async () => {
    const {client}=await import('/client.js'), row=client.snapshot().entries.find(e=>e.label==='Pay deposit');
    await client.deleteEntry(row.id,row.version); await client.sync();
  });
  await click('Review bank transactions');await click('Preview transactions');
  await expect(page.getByRole('checkbox',{name:'Import Pay deposit'})).toBeDisabled();
  await expect(page.locator('.plaid-detail').filter({hasText:/Previously removed$/})).toBeVisible();
  await click('Close');await click('Disconnect');await click('Disconnect institution');
  expect(removed).toBe(true);
  expect((await ledgerState(page)).entries.map(e=>e.label).sort()).toEqual(['Corner grocer','Existing espresso']);
});

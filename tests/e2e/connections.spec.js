import { test, expect, ledgerState, capture } from './host.js';
import { readFile } from 'node:fs/promises';

test('agent access is opt-in, inspectable and revocable; backups restore new rows only', async ({page, host})=>{
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
  });
  await page.goto(host.url);
  await expect.poll(()=>page.evaluate(async()=>(await import('/client.js')).client.snapshot().status)).toBe('synced');
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'Connections'}).click();
  const btn = name=>page.getByRole('button',{name,exact:true}).filter({visible:true});
  await expect(btn('Set up agent access')).toBeVisible();
  await expect(page.locator('.cx-plaid-slot')).toContainText('Plaid');
  await capture(page,'desktop-connections');
  await btn('Set up agent access').click();
  await expect(page.getByRole('radio',{name:/Analysis only/i})).toBeChecked();
  await btn('Enable agent access').click();
  const config = JSON.parse(await page.getByLabel('MCP server configuration').inputValue());
  expect(config.mcpServers.daymark.args).toContain('-mcp');
  await page.getByText('Direct API access',{exact:true}).click();
  await btn('Reveal API token').click();
  const tokenField = page.getByLabel('Bearer token',{exact:true});
  await expect(tokenField).toBeVisible();
  const verifyGrant = () => tokenField.evaluate(async field=>{
    const response=await fetch('/api/state',{headers:{Authorization:'Bearer '+field.value}});
    return response.status;
  });
  expect(await verifyGrant()).toBe(200);
  const readToken = await tokenField.inputValue();
  const writeProbe = token => page.evaluate(async token => {
    const entry={id:'scope-probe',kind:'expense',category:'other',label:'Scope check',amountCents:190,date:'2025-06-12'};
    return (await fetch('/api/entries/scope-probe',{method:'PUT', headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({entry,baseVersion:0})})).status;
  },token);
  expect(await writeProbe(readToken)).toBe(403);
  await btn('Close dialog').click();
  await btn('Change permissions').click();
  await page.getByRole('radio',{name:/Read and edit/i}).check();
  await btn('Save permissions').click();
  await expect(page.getByLabel('MCP server configuration')).toBeVisible();
  await page.getByText('Direct API access',{exact:true}).click();
  await btn('Reveal API token').click();
  const stored=await tokenField.inputValue();
  expect(stored).not.toBe(readToken);
  expect(await writeProbe(readToken)).toBe(401);
  expect(await writeProbe(stored)).toBe(200);
  await page.evaluate(async token=>{
    await fetch('/api/entries/scope-probe',{method:'DELETE', headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({baseVersion:1})});
  },stored);
  await btn('Close dialog').click();
  await btn('Revoke access').click();
  await page.getByRole('dialog').getByRole('button',{name:'Revoke access',exact:true}).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(await page.evaluate(async token=>(await fetch('/api/state',{headers:{Authorization:'Bearer '+token}})).status,stored)).toBe(401);

  await page.evaluate(async () => {
    const {client} = await import('/client.js');
    await client.saveEntry({id:'cx-backup-test',kind:'expense',label:'Weekend tea',category:'coffee',amountCents:250,date:'2025-06-12'});
    await client.sync();
  });
  const downloaded = page.waitForEvent('download');
  await btn('Export backup').click();
  const download = await downloaded;
  const backup = JSON.parse(await readFile(await download.path(),'utf8'));
  expect(backup.format).toBe('daymark-ledger');
  await btn('I saved the backup').click();
  expect(backup.entries.map(row=>row.id)).toEqual(['cx-backup-test']);
  const file = {name:'daymark-test.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(backup))};
  await page.locator('input[type=file].cx-file').setInputFiles(file);
  await expect(page.getByRole('dialog')).toContainText('1 existing transaction will be skipped');
  await expect(page.getByRole('dialog').getByRole('button',{name:'Restore backup',exact:true})).toBeDisabled();
  await btn('Close dialog').click();
  await page.evaluate(async () => {
    const { client } = await import('/client.js');
    const entry = client.snapshot().entries.find(row => row.id === 'cx-backup-test');
    await client.deleteEntry(entry.id, entry.version);
    await client.sync();
  });
  await expect.poll(async () => (await ledgerState(page)).entries.length).toBe(0);
  await page.locator('input[type=file].cx-file').setInputFiles(file);
  await expect(page.getByRole('dialog')).toContainText('1 deleted transaction to restore');
  await page.getByRole('dialog').getByRole('button',{name:'Restore backup',exact:true}).click();
  await expect.poll(async () => (await ledgerState(page)).entries.map(item => [item.label,item.amountCents])).toEqual([['Weekend tea',250]]);
  await page.reload();
  await page.locator('input[type=file].cx-file').setInputFiles(file);
  await expect(page.getByRole('dialog')).toContainText('1 existing transaction will be skipped');
  await expect(page.getByRole('dialog').getByRole('button',{name:'Restore backup',exact:true})).toBeDisabled();
});

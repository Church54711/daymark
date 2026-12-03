import { test, expect, capture } from './host.js';
import { attachAndroidShell, appVersion } from './android-shell.js';

const button = (root, name) => root.getByRole('button', { name, exact:true });
const openConnections = page => page.locator('nav').getByRole('link', { name:'Connections', exact:true }).filter({visible:true}).click();
const updateCard = page => page.getByRole('region', { name:'App updates' });
const updateEndpoint = url => url.pathname.startsWith('/api/updates');
const [major,minor,patch] = appVersion.split('.').map(Number);
const nextVersion = [major,minor,patch+1].join('.');
const replacementVersion = [major,minor,patch+2].join('.');

async function guardBrowserNetwork(context, origin) {
  const external = [];
  await context.route(/^https?:\/\//, async route => {
    if (new URL(route.request().url()).origin === origin) return route.fallback();
    external.push(new URL(route.request().url()).hostname);
    return route.abort('blockedbyclient');
  });
  return external;
}

test('Windows checks only on request, retries offline, and starts only the confirmed installer',async ({page,host})=>{
  const external=await guardBrowserNetwork(page.context(),host.origin);
  const calls=[];
  let installedVersion, checks=0, installs=0, releaseFirst;
  const paused=new Promise(resolve=>{releaseFirst=resolve;});
  await page.route(updateEndpoint,async route=>{
    const req=route.request(), method=req.method(), path=new URL(req.url()).pathname;
    const data=req.postDataJSON();
    calls.push({method,path,data});
    if (method==='GET' && path==='/api/updates') {
      // Read from the real local executable. All requests which could check
      // GitHub or launch an installer terminate in this test adapter below.
      const reply=await route.fetch();
      installedVersion=(await reply.json()).currentVersion;
      return route.fulfill({response:reply});
    }
    if (method==='POST' && path==='/api/updates/check') {
      checks++;
      if(checks===1) {
        await paused;
        return route.fulfill({status:503,json:{error:'GitHub could not be reached.'}});
      }
      return route.fulfill({json:{currentVersion:appVersion,latestVersion:checks===2?appVersion:nextVersion,state:checks===2?'current':'available'}});
    }
    if(method==='POST' && path==='/api/updates/install') {
      installs++;
      return installs===1 ? route.abort('connectionreset') : route.fulfill({json:{started:true}});
    }
    return route.fulfill({status:405,json:{error:'Unexpected update request.'}});
  });
  try {
    await page.goto(host.url);
    await expect(button(page,'Explore sample ledger')).toBeVisible();
    expect(calls).toEqual([]);
    await openConnections(page);
    const card=updateCard(page), check=button(card,'Check for updates');
    await expect(card).toContainText(appVersion);
    expect(installedVersion).toBe(appVersion);
    expect(calls.map(call=>[call.method,call.path])).toEqual([['GET','/api/updates']]);
    await check.click();
    await expect.poll(()=>checks).toBe(1);
    await expect(card.getByRole('button').first()).toBeDisabled();
    releaseFirst();
    await expect(card).toContainText(/could not|couldn’t|unavailable|retry|try again/i);
    await check.click();
    await expect(card).toContainText('Daymark is up to date.');
    const install=button(card,'Install update');
    await expect(install).toBeHidden();
    await check.click();
    await expect(card).toContainText(nextVersion);
    await expect(install).toBeEnabled();
    await install.click();
    const confirm=page.getByRole('dialog',{name:'Install Daymark update?'});
    await expect(confirm).toContainText(nextVersion);
    await capture(page,'desktop-update-confirmation');
    await button(confirm,'Cancel').click();
    await expect(confirm).toBeHidden();
    expect(calls.filter(call=>call.path.endsWith('/install'))).toEqual([]);
    await install.click();
    await button(confirm,'Install update').click();
    await expect(confirm).toBeHidden();
    await expect(card).toContainText('Windows disconnected');
    await expect(install).toBeHidden();
    await expect(check).toBeHidden();
    await page.locator('nav').getByRole('link',{name:'Activity',exact:true}).filter({visible:true}).click();
    await openConnections(page);
    await expect(card).toContainText('Windows disconnected');
    expect(installs).toBe(1);
    await expect(card).toContainText('reopen Daymark from Start');
    await expect(button(card,'Refresh installed version')).toBeHidden();
    await page.goto('about:blank');
    await page.goto(host.url);
    await openConnections(page);
    await expect(card).toContainText(appVersion);
    await expect(install).toBeHidden();
    await check.click();
    await install.click();
    await button(confirm,'Install update').click();
    await expect(card).toContainText('Installer started');
    await expect(card).toContainText('reopen Daymark from Start');
    await expect(check).toBeHidden();
    await expect(install).toBeHidden();
    expect(calls.filter(call=>call.path.endsWith('/check')).map(call=>call.data)).toEqual([{},{},{},{}]);
    expect(calls.filter(call=>call.path.endsWith('/install'))).toEqual([
      {method:'POST',path:'/api/updates/install',data:{version:nextVersion}},
      {method:'POST',path:'/api/updates/install',data:{version:nextVersion}}
    ]);
    expect(external).toEqual([]);
  } finally { releaseFirst(); }
});

test('an unpaired Android phone reviews the release before opening its download',async ({browser,host})=>{
  const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const calls=[];
  let latest=nextVersion;
  try {
    const external=await guardBrowserNetwork(context,host.origin);
    await context.route(updateEndpoint,route=>route.fulfill({status:405,json:{error:'Android must use the native updater.'}}));
    await attachAndroidShell(context,{updateRequest(method,path,data) {
      calls.push({method,path,data});
      if(method==='GET' && path==='/native/updates') return [200,{currentVersion:appVersion,state:'idle'}];
      if(method==='POST' && path==='/native/updates/check') return [200,{currentVersion:appVersion,latestVersion:latest,state:'available'}];
      if(method==='POST' && path==='/native/updates/install') {
        if(data?.version!==latest) return [409,{error:'The release changed. Check for updates again.'}];
        return [200,{started:true}];
      }
      return [405,{error:'Unexpected native update request.'}];
    }});
    const mobile=await context.newPage();
    await mobile.goto(host.origin);
    await expect(button(mobile,'Explore sample ledger')).toBeVisible();
    expect(calls).toEqual([]);
    await openConnections(mobile);
    const card=updateCard(mobile);
    await expect(card).toContainText(appVersion);
    expect(calls.map(call=>[call.method,call.path])).toEqual([['GET','/native/updates']]);
    await button(card,'Check for updates').click();
    await expect(card).toContainText(nextVersion);
    await button(card,'Download update').click();
    const confirm=mobile.getByRole('dialog',{name:'Download Daymark update?'});
    await expect(confirm).toContainText(nextVersion);
    await button(confirm,'Cancel').click();
    expect(calls.filter(call=>call.path.endsWith('/install'))).toEqual([]);
    await button(card,'Download update').click();
    latest=replacementVersion;
    await button(confirm,'Download update').click();
    await expect(confirm).toBeHidden();
    await expect(card).toContainText('The release changed');
    await expect(button(card,'Download update')).toBeHidden();
    await expect(card).not.toContainText('Download opened');
    await button(card,'Check for updates').click();
    await button(card,'Download update').click();
    await expect(confirm).toContainText(replacementVersion);
    await capture(mobile,'mobile-update-confirmation');
    await button(confirm,'Download update').click();
    await expect(confirm).toBeHidden();
    await expect(card).toContainText('Choose a browser if prompted');
    await button(card,'Download update').click();
    await expect(confirm).toContainText(replacementVersion);
    await button(confirm,'Cancel').click();
    expect(calls.filter(call=>call.path.endsWith('/install'))).toHaveLength(2);
    await button(card,'Download update').click();
    await button(confirm,'Download update').click();
    await expect(card).toContainText('Choose a browser if prompted');
    expect(calls.filter(call=>call.method==='POST')).toEqual([
      {method:'POST',path:'/native/updates/check',data:{}},
      {method:'POST',path:'/native/updates/install',data:{version:nextVersion}},
      {method:'POST',path:'/native/updates/check',data:{}},
      {method:'POST',path:'/native/updates/install',data:{version:replacementVersion}},
      {method:'POST',path:'/native/updates/install',data:{version:replacementVersion}}
    ]);
    expect(external).toEqual([]);
  } finally { await context.close(); }
});

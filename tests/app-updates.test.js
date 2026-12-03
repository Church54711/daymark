import test from 'node:test';
import assert from 'node:assert/strict';
import {updatesFor} from '../web/app-updates.js';
import {LedgerClient} from '../web/client.js';

const installed={currentVersion:'1.0.0',latestVersion:'',state:'idle'};
const offer={...installed,latestVersion:'1.0.1',state:'available'};
function fixture(platform,handle) {
  const calls=[];
  const client={snapshot:()=>({platform}),request(method,path,body){
    calls.push({method,path,body});
    return handle(path,body);
  }};
  return {calls,client,updates:updatesFor(client)};
}

test('reading the installed version is local and checking releases requires a separate action',async()=>{
  for (const [platform,base] of [['windows','/api/updates'],['android','/native/updates']]) {
    const {updates,calls}=fixture(platform,path=>path.endsWith('/check')?offer:installed);
    const phases=[];
    const stop=updates.subscribe(model=>phases.push(model.phase));
    assert.equal(calls.length,0);
    await updates.load();
    assert.deepEqual(calls,[{method:'GET',path:base,body:undefined}]);
    assert.equal(updates.current.currentVersion,'1.0.0');
    await updates.check();
    assert.deepEqual(calls.at(-1),{method:'POST',path:base+'/check',body:{}});
    assert.equal(updates.current.state,'available');
    assert.deepEqual(phases,['ready','loading','ready','checking','ready']);
    stop();
  }
});

test('native release state controls the offer and the confirmed version remains pinned across navigation',async()=>{
  let complete;
  const {client,updates,calls}=fixture('windows',path=>path.endsWith('/install')?new Promise(resolve=>{complete=resolve;}):offer);
  await updates.load();
  await updates.install('1.9.0');
  assert.equal(calls.length,1);
  const request=updates.install('1.0.1');
  assert.equal(updates.current.phase,'installing');
  const otherView=updatesFor(client);
  await otherView.install('1.0.1');
  await otherView.check();
  await otherView.load();
  assert.equal(calls.length,2);
  assert.deepEqual(calls.at(-1),{method:'POST',path:'/api/updates/install',body:{version:'1.0.1'}});
  complete({started:true});
  await request;
  assert.equal(updates.current.phase,'started');
  await otherView.install('1.0.1');
  assert.equal(calls.length,2);
  const same=fixture('windows',()=>({...offer,state:'current'}));
  await same.updates.load();
  await same.updates.install('1.0.1');
  assert.equal(same.calls.length,1);
});

test('only the installer uses the Windows host download deadline',async()=>{
  const calls=[];
  const win={fetch:async(path,options)=>{
    calls.push({path,options});
    return Response.json({started:true});
  }};
  const client=new LedgerClient({platform:'windows',win});
  assert.deepEqual(await client.request('POST','/api/updates/install',{version:'1.0.2'}),{started:true});
  assert.equal(calls[0].options.signal,undefined);
  await client.request('POST','/api/updates/check',{});
  assert.ok(calls[1].options.signal instanceof AbortSignal);
});

test('lost Windows install acknowledgment requires reopening the app before another attempt',async()=>{
  const {updates,calls}=fixture('windows',path=>{
    if (path.endsWith('/install')) throw new TypeError('Failed to fetch');
    return offer;
  });
  await updates.check();
  await updates.install('1.0.1');
  assert.equal(updates.current.phase,'uncertain');
  await updates.check();
  await updates.install('1.0.1');
  assert.equal(calls.length,2);
  await updates.load();
  assert.equal(updates.current.phase,'uncertain');
  assert.equal(calls.length,2);
  const reopened=fixture('windows',()=>installed);
  await reopened.updates.load();
  assert.equal(reopened.updates.current.phase,'ready');
  assert.equal(reopened.calls[0].method,'GET');
});

test('a stale Android offer requires a new check and a confirmed browser handoff',async()=>{
  let latest='1.0.1';
  const {updates,calls}=fixture('android',(path,body)=>{
    if (path.endsWith('/install')) {
      if (body.version!==latest) throw Object.assign(new Error('The release changed. Check again.'),{status:409});
      return {started:true};
    }
    return {...offer,latestVersion:latest};
  });
  await updates.check();
  latest='1.0.2';
  await updates.install('1.0.1');
  assert.equal(updates.current.phase,'ready');
  assert.equal(updates.current.state,'idle');
  assert.match(updates.current.error,/release changed/);
  await updates.install('1.0.1');
  assert.equal(calls.length,2);
  await updates.check();
  await updates.install('1.0.2');
  assert.equal(updates.current.phase,'started');
  await updates.install('1.0.2');
  assert.equal(calls.length,5);
  const expected={method:'POST',path:'/native/updates/install',body:{version:'1.0.2'}};
  assert.deepEqual(calls.slice(-2),[expected,expected]);
});

test('a failed manual check is retryable and incomplete release information cannot launch an updater',async()=>{
  let response;
  const {updates,calls}=fixture('android',()=>{
    if (!response) throw new TypeError('Failed to fetch');
    return response;
  });
  await updates.check();
  assert.match(updates.current.error,/internet connection/);
  response={currentVersion:'1.0.0',state:'available'};
  await updates.check();
  assert.match(updates.current.error,/incomplete version/);
  await updates.install('1.0.1');
  assert.equal(calls.length,2);
  response=offer;
  await updates.check();
  assert.equal(updates.current.error,'');
  assert.equal(updates.current.latestVersion,'1.0.1');
});

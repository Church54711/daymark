import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeBackup,pairingLink,parsePairing,previewBackup,readBackup} from '../web/connections-data.js';
import qrCode from '../web/vendor/qrcode.js';

const plan = {startingCents:-20, monthlyIncomeCents:100_000, monthlyExpenseCents:50_000,
  cutCents:1000, cutFrequency:'week', retirementCents:0, contributionCents:0,
  matchCents:0, annualRate:4, years:20, accountType:'401k', savingsStartDate:'2025-02-28'};
const coffee = {id:'coffee-1',kind:'expense',label:'Coffee',category:'coffee',amountCents:490,date:'2024-02-29',version:2,note:''};
const details = {url:'https://192.168.1.30:47832',fingerprint:'ba'.repeat(32),code:'ABC239ZK'};

test('one-time pairing links round-trip through a local QR encoder',()=>{
  const link = pairingLink(details);
  assert.deepEqual(parsePairing(link),details);
  const qr = qrCode(0,'M');
  qr.addData(link,'Byte'); qr.make();
  assert.match(qr.createDataURL(4,16),/^data:image\/gif;base64,/);
  assert.deepEqual(parsePairing(JSON.stringify(details)),details);
});

test('manual pairing rejects incomplete fingerprints and credentials embedded in origins',()=>{
  for (const changes of [{url:'http://pc:47832'},{url:'https://user@pc:47832'},{url:'https://pc/path'},
    {fingerprint:'ab'},{code:''}]) {
    assert.throws(()=>parsePairing({...details,...changes}));
  }
  assert.throws(()=>parsePairing('https://pc/'));
});

test('backup exports only records and plan values, excluding version and credentials',()=>{
  const copy = makeBackup({entries:[coffee],plan,token:'private',paired:true,conflicts:[],devices:['phone']});
  assert.equal(copy.entries[0].version,undefined);
  assert.equal(copy.token,undefined);
  assert.deepEqual(readBackup(JSON.stringify(copy)),{plan, entries:[{id:coffee.id,kind:coffee.kind,
    label:coffee.label,category:coffee.category,amountCents:coffee.amountCents,date:coffee.date,note:''}]});
});

test('restore preview preserves updates to current records and counts new entries separately',()=>{
  const second = {...coffee,id:'coffee-2'};
  const backup = readBackup(JSON.stringify(makeBackup({entries:[coffee,second],plan})));
  const diff = previewBackup(backup,{entries:[{...coffee,amountCents:520}],plan:{...plan,years:25}});
  assert.deepEqual(diff.fresh.map(e=>e.id),['coffee-2']);
  assert.equal(diff.existing,1);
  assert.equal(diff.changed,1);
  assert.equal(diff.planDiffers,true);
  assert.equal(previewBackup(backup,{entries:[coffee,second],plan}).fresh.length,0);
});

test('validate the full backup before restoring any records',()=>{
  const backup=makeBackup({entries:[coffee],plan});
  for (const changes of [{date:'2025-02-29'},{date:'2024-02-31'},{id:'../id'},{label:' '},{amountCents:1.2},{note:'x'.repeat(2001)}]) {
    assert.throws(()=>readBackup(JSON.stringify({...backup,entries:[coffee,{...coffee,id:'bad',...changes}]})));
  }
  assert.throws(()=>readBackup(JSON.stringify({...backup,entries:[coffee,coffee]})),/same ID/);
  assert.throws(()=>readBackup(JSON.stringify({...backup,plan:{...plan,annualRate:150}})),/plan/);
  assert.throws(()=>readBackup(JSON.stringify({...backup,version:2})),/version/);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {backupDue,makeBackup,pairingLink,parsePairing,previewBackup,readBackup,recoveryExport,restoreOutcome,transactionCSV} from '../web/connections-data.js';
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

test('restore preview identifies deleted IDs and preserves new plan fields in older backups',()=>{
  const old = readBackup(JSON.stringify(makeBackup({entries:[coffee],plan})));
  const currentPlan={...plan,years:21,monthlyLimits:{coffee:12000},recurringEntries:[{
    id:'tpl_1',kind:'expense',label:'Rent',category:'housing',amountCents:98000,day:1,startMonth:'2025-01',
  }]};
  const current={entries:[],plan:currentPlan,tombstones:{[coffee.id]:4}};
  const diff=previewBackup(old,current);
  assert.equal(diff.fresh.length,0);
  assert.deepEqual(diff.deleted.map(e=>e.id),[coffee.id]);
  assert.equal(diff.restorePlan.years,20);
  assert.deepEqual(diff.restorePlan.monthlyLimits,currentPlan.monthlyLimits);
  assert.deepEqual(diff.restorePlan.recurringEntries,currentPlan.recurringEntries);
  const cleared=readBackup(JSON.stringify(makeBackup({entries:[],plan:{...plan,monthlyLimits:{},recurringEntries:[]}})));
  assert.deepEqual(previewBackup(cleared,current).restorePlan.monthlyLimits,{});
  assert.deepEqual(previewBackup(cleared,current).restorePlan.recurringEntries,[]);
});

test('invalid plan targets and schedules are rejected before any restored writes',()=>{
  const base=makeBackup({entries:[],plan});
  for(const extras of [{monthlyLimits:{income:50}}, {monthlyLimits:{coffee:-1}}, {monthlyLimits:{constructor:200}},
    {monthlyLimits:null}, {recurringEntries:[{id:'repeat'}]}, {recurringEntries:[{id:'ok',day:32}]}]){
    assert.throws(()=>readBackup(JSON.stringify({...base,plan:{...plan,...extras}})),/backup/);
  }
});

test('CSV preserves cents and escapes CSV delimiters and spreadsheet formulas in all user text',()=>{
  const income={...coffee,id:'second',kind:'income',amountCents:1205,label:'=1+1',category:'@test',note:'\n=6'};
  const csv=transactionCSV({entries:[{...coffee,label:'Tea, "large"',note:'  +5'},income]});
  assert.ok(csv.startsWith('\ufeffDate,Description,Category,Debit,Credit,Note\r\n'));
  assert.ok(csv.includes('"Tea, ""large""","coffee",4.90,,"\'  +5"\r\n'));
  assert.ok(csv.includes('"\'=1+1","\'@test",,12.05,"\'\n=6"'));
});

test('backup reminders require real records and respect confirmed saves and week-long snoozes',()=>{
  const now=Date.parse('2025-05-01T12:00:00Z');
  const ledger={workspaceId:'host-a',entries:[coffee],planVersion:0};
  assert.equal(backupDue({...ledger,entries:[]},{},now),false);
  assert.equal(backupDue({...ledger,workspaceId:null},{},now),false);
  assert.equal(backupDue({...ledger,demo:true},{},now),false);
  assert.equal(backupDue(ledger,{},now),true);
  assert.equal(backupDue(ledger,{savedAt:'2025-04-02T12:00:00Z'},now),false);
  assert.equal(backupDue(ledger,{savedAt:'2025-04-01T12:00:00Z'},now),true);
  assert.equal(backupDue(ledger,{snoozedAt:'2025-04-25T12:00:00Z'},now),false);
  assert.equal(backupDue(ledger,{snoozedAt:'2025-04-24T12:00:00Z'},now),true);
});

test('restore confirmation belongs to those operations even if the ledger later reports an empty queue',()=>{
  const settled={total:2,acknowledged:2,queued:0,skipped:1,conflicts:0,changed:0,keptWindows:0};
  assert.equal(restoreOutcome(settled,'windows',true),'Confirmed on Windows. 1 record skipped.');
  const mixed={...settled,total:3,acknowledged:1,queued:1,keptWindows:1};
  const progress=restoreOutcome(mixed,'android',true);
  assert.match(progress,/1 change confirmed on Windows/);
  assert.match(progress,/1 change waiting for Windows confirmation/);
  assert.match(progress,/kept the Windows version for 1 change/);
  assert.doesNotMatch(progress,/^Confirmed on Windows\./);
  const lost={...settled,total:1,acknowledged:0,keptWindows:1,skipped:0};
  assert.equal(restoreOutcome(lost,'windows',true),'You kept the Windows version for 1 change.');
  assert.match(restoreOutcome({...lost,keptWindows:0,changed:1},'windows',true),/superseded/);
  assert.match(restoreOutcome({...lost,keptWindows:0,conflicts:1},'windows',true),/awaiting a decision/);
  assert.match(restoreOutcome({...lost,keptWindows:0,queued:1},'android',false),/saved on this phone/);
});

test('identity-specific recovery retains deletion intent and plan edits, with a separate portable export',()=>{
  const previous={workspaceId:'android:old:ledger-a',format:'daymark-workspace-recovery',version:1,planVersion:4,
    entries:[coffee],plan,conflicts:{},tombstones:{former:3},token:'omit',pendingOperations:[
      {operation:'delete',id:'former',before:{...coffee,id:'former'},value:null,baseVersion:2,opId:'op1'},
      {operation:'plan',id:'plan',value:plan,baseVersion:3,opId:'op2'},
    ]};
  const complete=recoveryExport(previous,previous.workspaceId);
  assert.deepEqual(complete.pendingOperations,previous.pendingOperations);
  assert.deepEqual(complete.tombstones,{former:3});
  assert.equal(complete.token,undefined);
  assert.throws(()=>recoveryExport(previous,'android:new:ledger-b'),/selected ledger/);
  assert.throws(()=>readBackup(JSON.stringify(complete)),/original ledger/);
  const portable=recoveryExport(previous,previous.workspaceId,true);
  assert.equal(portable.format,'daymark-ledger');
  assert.equal(portable.pendingOperations,undefined);
  assert.equal(portable.workspaceId,undefined);
  assert.equal(readBackup(JSON.stringify(portable)).entries[0].id,coffee.id);
});

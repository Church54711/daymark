import test from 'node:test';
import assert from 'node:assert/strict';
import {bulkSelectable,categoryHistory,copyMapping,layoutSignature,parseMoney,parseDate,parseCSV,mapTable,parseOFX,prepareImport,pdfTable,readDelimited,decodeStatement,mappingError,suggestCategory} from '../web/statement-parser.js';
import {receiptStatus} from '../web/imports.js';
import {reviewPlaidRows} from '../web/plaid.js';
import {createHash} from 'node:crypto';
import {captureDeletionReview,deletionApprovalTokens,deletionMatches,digest,retainReviewedRow,statementMatch} from '../web/statement-parser.js';

test('CSV preamble, delimiter detection, multiline quoting, and exact money cents',()=>{
  const table = parseCSV('\uFEFFChecking 1234\r\nDate;Description;Amount\r\n12/01/2026;"A, ""tea""\r\nshop";"($1,014.09)"\r\n');
  assert.deepEqual(table.headers,['Date','Description','Amount']);
  const {records,rejected} = mapTable(table);
  assert.deepEqual(rejected,[]);
  assert.equal(records[0].date,'2026-12-01');
  assert.equal(records[0].amountCents,101409);
  assert.equal(records[0].kind,'expense');
  assert.equal(records[0].label,'A, "tea"\nshop');
  assert.throws(()=>readDelimited('Date,Name\n1,"unterminated',','),/closing/);
});

test('check exact dollar amounts, grouping, sign markers, and overflows',()=>{
  for (const [input,cents] of [['+$1.3',130],['$-2.40',-240],['2.40 DR',-240],['2.40-',-240],['(2.40)',-240],['0',0],['$1,000.05',100005],['12.00CR',1200]]) assert.equal(parseMoney(input),cents,input);
  for (const invalid of ['1e4','1,23','-2.00CR','$','--12','3.001','100000000000000000.00','NaN','3,21.00']) assert.equal(parseMoney(invalid),null,invalid);
});

test('validate real dates and allow explicit day/month interpretation',()=>{
  assert.equal(parseDate('2/29/2024'),'2024-02-29');
  assert.equal(parseDate('2/29/2025'),'');
  assert.equal(parseDate('03/04/26','dmy'),'2026-04-03');
  assert.equal(parseDate('03/04','mdy',2025),'2025-03-04');
  assert.equal(parseDate('03/04'),'');
});

test('split columns, dual amounts, zero amounts and invalid dates',()=>{
  const table=parseCSV('Transaction Date,Payee,Withdrawals,Deposits\n12/1/26,Market,18.12,\n12/2/26,Employer,,2000\n12/3/26,Wrong,4,6\n2/29/2026,Invalid,,4\n12/4/26,Ignore,0,0');
  const result=mapTable(table);
  assert.deepEqual(result.records.map(r=>[r.kind,r.amountCents]),[['expense',1812],['income',200000]]);
  assert.deepEqual(result.rejected.map(r=>r.line),[4,5,6]);
  assert.match(mappingError({...table.mapping,credit:table.mapping.debit}),/different/);
});

test('inverted credit-card exports and explicit credit/debit markers',()=>{
  const table=parseCSV('Date\tMerchant\tAmount\tType\n12/4/26\tCafe\t5.75\tPurchase\n12/4/26\tRefund\t-2\tCredit\n12/4/26\tDelivery\t3\t');
  assert.deepEqual(mapTable(table,{...table.mapping,positive:'expense'}).records.map(x=>x.kind),['expense','income','expense']);
  assert.equal(suggestCategory('Uber Eats Delivery','expense'),'dining');
});

const ofx = (acct, fitid='ABC')=>'<STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>74<ACCTID>'+acct+'</BANKACCTFROM><BANKTRANLIST>' +
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260304120000.000[-5:EST]<TRNAMT>-1.23<FITID>'+fitid+'<NAME>A &amp; B</STMTTRN></BANKTRANLIST></STMTRS>';

test('OFX and QFX group identities by account and transaction, preserve SGML entities',async()=>{
  const data = parseOFX('<OFX>'+ofx('001')+ofx('002')+'</OFX>');
  assert.equal(data.records.length,2);assert.equal(data.records[0].label,'A & B');
  assert.equal(data.records[0].date,'2026-03-04');assert.equal(data.records[0].amountCents,123);
  const one=await prepareImport(data.records,[],'A');
  assert.equal(one.filter(x=>x.selected).length,2);
  assert.notEqual(one[0].id,one[1].id);
  const repeated=await prepareImport(data.records,one,'B');
  assert.ok(repeated.every(x=>x.already));
  assert.throws(()=>parseOFX(ofx('001').replace('USD','EUR')),/US dollars/);
});

test('reimport survives partial commits, same-day identical purchases, edits and overlapping exports',async()=>{
  const table=parseCSV('Date,Description,Amount\n12/1/26,Milk tea,-5.15\n12/1/26,Milk tea,-5.15\n12/2/26,Transfer to savings,-9.00');
  const {records}=mapTable(table);
  const first=await prepareImport(records,[],'original');
  assert.equal(first.filter(x=>x.selected).length,2);
  assert.notEqual(first[0].id,first[1].id);
  assert.ok(first[2].transfer && !first[2].selected);
  const partial=await prepareImport(records,[{...first[0],label:'Changed after import'}],'original');
  assert.ok(partial[0].already); assert.ok(partial[1].selected);
  const overlap=await prepareImport(records,[first[1]],'another export');
  assert.ok(overlap[0].possible && !overlap[0].selected);
  assert.ok(overlap[1].selected);
});

test('PDF only admits dated single-amount transaction lines and keeps explicit direction',()=>{
  const table=pdfTable([
    {line:1,text:'03/15 Opening balance 1,000.00'}, {line:2,text:'03/16 Cafe 4.00'},
    {line:3,text:'03/17 Direct deposit 80.00 CR'}, {line:4,text:'03/18 Shop -20.00 1,056.00'}
  ]);
  assert.equal(table.needsYear,true); assert.equal(table.rejected.length,2);
  const mapped=mapTable(table,{...table.mapping,yearHint:'2026'});
  assert.deepEqual(mapped.records.map(x=>[x.label,x.kind,x.amountCents]),[['Cafe','expense',400],['Direct deposit','income',8000]]);
});

test('UTF-16 bank exports with BOM',()=>{
  const bytes=Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('Date,Description,Amount\n12/1/26,Tea,-4','utf16le')]);
  assert.equal(mapTable(parseCSV(decodeStatement(bytes))).records[0].amountCents,400);
});

test('headerless exports keep their first transaction and ambiguous amount columns need explicit mapping',()=>{
  const t = parseCSV('"26/04/2026","-15.00","*","","Coffee shop"\n"27/04/2026","-6.10","*","","Second"');
  assert.equal(t.mapping.dateOrder,'dmy');
  assert.deepEqual(mapTable(t).records.map(x=>[x.label,x.amountCents]),[['Coffee shop',1500],['Second',610]]);
  const multi=parseCSV('12/1/26,Shop,-3.50,1200.00');
  assert.equal(multi.mapping.amount,-1);
  assert.equal(mapTable(multi,{...multi.mapping,amount:2}).records[0].amountCents,350);
});

test('bulk selection cannot opt in a duplicate, transfer, or exact match',()=>{
  const rows = [{selected:false},{possible:true,selected:false},{transfer:true,selected:false},{already:true,selected:false}];
  for (const row of rows.filter(bulkSelectable)) row.selected=true;
  assert.deepEqual(rows.map(r=>r.selected),[true,false,false,false]);
  rows[1].selected=true; // An explicit row-level choice survives toggle-all.
  for (const row of rows.filter(bulkSelectable)) row.selected=false;
  assert.deepEqual(rows.map(r=>r.selected),[false,true,false,false]);
});

test('layout remembers only header shape and allowed mapping fields',async()=>{
  const a=parseCSV('Date,Description,Amount\n12/1/26,Tea,-4.00');
  const b=parseCSV(' DATE ,DESCRIPTION,amount\n12/2/26,Another shop,-1.00');
  assert.match(await layoutSignature(a),/^[a-f0-9]{64}$/);
  assert.equal(await layoutSignature(a),await layoutSignature(b));
  assert.notEqual(await layoutSignature(a),await layoutSignature({...a,headers:a.headers.toReversed()}));
  assert.equal(await layoutSignature(parseCSV('12/1/26,Private shop,-4.00')),null);
  const mapping=copyMapping({...a.mapping,positive:'expense',extra:'Private shop'},3);
  assert.equal(mapping.positive,'expense');
  assert.ok(!Object.hasOwn(mapping,'extra'));
  assert.equal(copyMapping({...mapping,amount:5},3),null);
  assert.equal(copyMapping({...mapping,mode:'unknown'},3),null);
});

test('same-merchant history respects custom categories, transaction kind, and ambiguous history',async()=>{
  const history = [
    {id:'a',label:'RAIN + RIVER',kind:'expense',category:'Gifts',date:'2025-01-01',amountCents:500},
    {id:'b',label:'Rain + River',kind:'income',category:'income',date:'2025-01-02',amountCents:600}
  ];
  const foo = categoryHistory(history);
  assert.equal(foo('rain & river','expense'),'Gifts');
  assert.equal(foo('rain and river','expense'),undefined);
  assert.equal(foo('rain + river','income'),undefined);
  assert.equal(categoryHistory([...history,{...history[0],category:'shopping'}])('Rain + River','expense'),undefined);
  const table = parseCSV('Date,Description,Amount\n12/1/26,Rain + River,-5.00\n12/2/26,Rain + River,15.00');
  const [expense,income]=await prepareImport(mapTable(table).records,history,'file');
  assert.equal(expense.category,'Gifts');
  assert.equal(income.category,'income');
});

test('receipts distinguish queued, confirmed, skipped, and conflicted outcomes',()=>{
  const state={status:'offline'};
  assert.match(receiptStatus({queued:2,saved:1,conflicts:1},state),/1 transaction saved to Windows.*2 transactions saved on this device.*1 sync conflict/);
  assert.match(receiptStatus({undoRequested:true,undoQueued:1,skipped:1,undone:2},state),/2 transactions removed.*1 removal queued until Windows reconnects.*1 transaction skipped/);
  assert.match(receiptStatus({queued:1},{status:'local',platform:'android',paired:false}),/until you pair with Windows/);
});

test('OFX transfer type and destination-account metadata require individual selection under a neutral merchant',async()=>{
  const neutral = ofx('001','x1').replace('A &amp; B','ACH ONLINE');
  for (const fixture of [
    neutral.replace('<TRNTYPE>DEBIT','<TRNTYPE>XFER'),
    neutral.replace('</STMTTRN>','<BANKACCTTO><ACCTID>002</BANKACCTTO></STMTTRN>'),
    neutral.replace('</STMTTRN>','<MEMO>Transfer to savings</STMTTRN>')
  ]) {
    const [row] = await prepareImport(parseOFX(fixture).records,[],'ofx');
    assert.equal(row.label,'ACH ONLINE');
    assert.equal(row.transfer,true);
    assert.equal(row.selected,false);
  }
  const [ordinary] = await prepareImport(parseOFX(neutral).records,[],'ofx');
  assert.equal(ordinary.selected,true);
});

test('CSV structured types and categories identify transfers in signed and split exports',async()=>{
  for (const csv of [
    'Date,Description,Amount,Transaction Type\n12/1/26,ACH ONLINE,-12.34,Internal Transfer',
    'Date,Description,Debit,Credit,Transaction Type\n12/1/26,ACH ONLINE,12.34,,XFER',
    'Date,Description,Amount,Category\n12/1/26,ACH ONLINE,-12.34,Credit Card Payment'
  ]) {
    const [row]=await prepareImport(mapTable(parseCSV(csv)).records,[],'csv');
    assert.equal(row.transfer,true);
    assert.equal(row.selected,false);
  }
  const [neutral]=await prepareImport(mapTable(parseCSV('Date,Description,Amount,Type\n12/1/26,ACH ONLINE,-12.34,ACH')).records,[],'csv');
  assert.equal(neutral.selected,true);
});

test('file and Plaid previews skip manual deletions and conflicts, and offer an undo-restorable transaction with its original ID',async()=>{
  const records=mapTable(parseCSV('Date,Description,Amount\n12/1/26,Manual,-1\n12/2/26,In conflict,-2\n12/3/26,Undone,-3')).records;
  const first=await prepareImport(records,[],'same file');
  const [removed,blocked,undone]=first;
  const state = {manuallyDeletedIds:[removed.id],blockedEntryIds:[blocked.id],undoRestorableIds:{[undone.id]:2}};
  const file = await prepareImport(records,[],'same file',state);
  const bank = await reviewPlaidRows(first,[],state);
  for (const group of [file,bank]) {
    assert.equal(group[0].selected,false);assert.equal(group[0].removed,true);
    assert.equal(group[1].selected,false);assert.equal(group[1].blocked,true);
    assert.equal(group[2].selected,true);
  }
  assert.deepEqual(file.filter(bulkSelectable).map(row=>row.id),[undone.id]);
  assert.deepEqual(bank.map(row=>row.locked),[true,true,false]);
  assert.equal(bank[2].entry.id,undone.id);
});

const readRows = text=>mapTable(parseCSV(text)).records;
const date = '2026-12-01';
const csvSource = 'Date,Description,Amount,Account ID,Transaction ID,Institution\n';
const expense = {date,kind:'expense',amountCents:470,label:'Tea room'};

test('source fingerprints use the host format, preserve non-ASCII letters and spaces, and ignore review edits',async()=>{
  const row = {...expense,label:'\tTEA  CAFÉ\n\u00a0X\u00a0\r'};
  const expected = createHash('sha256').update('2026-12-01\nexpense\n470\ntea cafÉ \u00a0x\u00a0','utf8').digest('hex');
  assert.equal(await statementMatch(row),expected);
  const [source] = await prepareImport(readRows('Date,Description,Amount\n'+date+',Tea ROOM,-4.70'),[],'A');
  const edited = {...source,label:'Gift for Tina',amountCents:450,kind:'income',date:'2026-12-02'};
  const corrected = await deletionMatches({pendingDeletedEntries:[edited]});
  assert.equal(corrected[source.id],await statementMatch(expense));
  const [overlap]=await prepareImport(readRows('Date,Description,Amount\n'+date+',tea room,-4.70'),[],'B',{
    manuallyDeletedIds:[source.id],pendingDeletedEntries:[edited],tombstones:{[source.id]:2}
  });
  assert.notEqual(overlap.id,source.id);
  assert.ok(overlap.possibleRemoval && !overlap.selected && !bulkSelectable(overlap));
  assert.ok(!overlap.removed); // A distinct, real purchase may be selected individually.
  const [liveOverlap]=await prepareImport(readRows('Date,Description,Amount\n'+date+',tea room,-4.70'),[edited],'B');
  assert.ok(liveOverlap.possible && !liveOverlap.selected);
});

test('account-scoped CSV bank references survive reordering and preserve earlier exact-file identities',async()=>{
  const raw = date+',Tea room,-4.70,Checking-01943,Ref-123,Example Bank';
  const original = readRows(csvSource+raw), first=(await prepareImport(original,[],'old'))[0];
  for (const alias of ['FITID','Reference ID','Transaction ID']) {
    const rows=readRows(csvSource.replace('Transaction ID',alias)+date+',Bus,-2.00,Checking-01943,Ref-122,Example Bank\n'+raw);
    const [,overlap]=await prepareImport(rows,[],'different',{manuallyDeletedIds:[first.id],deletedImportMatches:{[first.id]:first.statementMatch}});
    assert.equal(overlap.id,first.id);assert.ok(overlap.removed && !overlap.selected);
    const [,restored]=await prepareImport(rows,[],'different',{undoRestorableIds:{[first.id]:2},deletedImportMatches:{[first.id]:first.statementMatch}});
    assert.equal(restored.id,first.id);assert.ok(restored.selected);
  }
  const legacy='imp-'+(await digest('old:row:2')).slice(0,40);
  assert.notEqual(legacy,first.id);
  const [present]=await prepareImport(original,[{...expense,id:legacy,label:'Manually renamed'}],'old');
  const [removed]=await prepareImport(original,[],'old',{manuallyDeletedIds:[legacy]});
  const [undone]=await prepareImport(original,[],'old',{undoRestorableIds:{[legacy]:2}});
  assert.ok(present.already);assert.ok(removed.removed);assert.ok(undone.selected);
  assert.ok([present,removed,undone].every(item=>item.id===legacy));
  const [otherAccount]=await prepareImport(readRows(csvSource+raw.replace('01943','01944')),[],'old');
  const [otherBank]=await prepareImport(readRows(csvSource+raw.replace('Example Bank','Another Bank')),[],'old');
  assert.notEqual(first.id,otherAccount.id);assert.notEqual(first.id,otherBank.id);
});

test('missing scope or reference, generic account names, and masked account numbers fall back to file identity',async()=>{
  for(const [acct,ref] of [['','x123'],['Checking','x123'],['xxxx 1234','x123'],['Checking-12345',''],['Checking-12345','N/A']]){
    const rows=readRows(csvSource+date+',Shop,-4.70,'+acct+','+ref+',');
    const [a]=await prepareImport(rows,[],'A'), [b]=await prepareImport(rows,[],'B');
    assert.notEqual(a.id,b.id);
    assert.equal(a.statementMatch,b.statementMatch);
  }
});

test('one prior manual deletion does not suppress every identical purchase or double-count exact or undoable rows',async()=>{
  const rows=readRows('Date,Description,Amount\n'+Array(4).fill(date+',Tea room,-4.70').join('\n'));
  const originals=await prepareImport(rows,[],'A'), [a,b,c]=originals;
  const states={manuallyDeletedIds:[a.id],deletedImportMatches:{[a.id]:a.statementMatch},undoRestorableIds:{[c.id]:2},tombstones:{[a.id]:2,[c.id]:2}};
  const same=await prepareImport(rows,[b],'A',states);
  assert.deepEqual(same.map(r=>[r.removed,r.already,r.possibleRemoval,r.selected]),[
    [true,false,false,false],[false,true,false,false],[false,false,false,true],[false,false,false,true]
  ]);
  const other=await prepareImport(rows,[b],'B',states);
  assert.equal(other.filter(r=>r.possibleRemoval).length,1);
  assert.equal(other.filter(r=>r.possible).length,1);
  assert.equal(other.filter(bulkSelectable).length,2);
});

test('reused bank references never hide a distinct CSV or OFX purchase; conflicting fields are reviewable',async()=>{
  const csv=csvSource+date+',Coffee,-4,Checking-01943,nonunique,Bank\n'+date+',Sandwich,-9,Checking-01943,nonunique,Bank';
  const ofxDoc='<OFX>'+ofx('001','same')+ofx('001','same').replace('A &amp; B','Other shop')+'</OFX>';
  for(const records of [readRows(csv),parseOFX(ofxDoc).records]) {
    const previous=(await prepareImport(records.slice(0,1),[],'another file'))[0];
    const fresh=await prepareImport(records,[],'file');
    assert.notEqual(fresh[0].id,fresh[1].id);
    assert.ok(fresh.every(r=>r.ambiguousId && !r.selected && !r.already));
    const againstOld=await prepareImport(records,[previous],'file');
    assert.ok(againstOld[0].already && againstOld[1].ambiguousId && !againstOld[1].already);
    const [collision]=await prepareImport(records.slice(1),[previous],'another period');
    assert.ok(collision.ambiguousId && !collision.selected);
    const reread=await prepareImport(records,[{...fresh[1],label:'Edited item'}],'file');
    assert.ok(reread[1].already);assert.ok(!reread[0].already);
  }
});

test('plain card payment at a merchant is eligible while a credit-card repayment is flagged',async()=>{
  const rows=readRows('Date,Description,Amount,Type\n'+date+',Tea room,-4.70,Card Payment\n'+date+',Card balance,-35.00,Credit Card Payment');
  const [purchase,payment]=await prepareImport(rows,[],'card');
  assert.ok(purchase.selected && !purchase.transfer);assert.ok(!payment.selected && payment.transfer);
});

test('review tokens use the full sorted ASCII id:version set and omit incomplete signatures',async()=>{
  const hash=await statementMatch(expense), other=await statementMatch({...expense,label:'Grocer'});
  const matches={z:hash,a:hash,A:hash,tx_other:other}, versions={a:3,A:2,z:11,tx_other:4};
  const tokens=await deletionApprovalTokens(matches,versions);
  assert.equal(tokens.get(hash),createHash('sha256').update('A:2\na:3\nz:11').digest('hex'));
  assert.equal(tokens.get(other),await digest('tx_other:4'));
  assert.equal((await deletionApprovalTokens({},{})).size,0);
  for(const invalid of [undefined,0,-1,1.5,'2',Infinity]){
    const partial=await deletionApprovalTokens(matches,{...versions,A:invalid});
    assert.ok(!partial.has(hash));assert.ok(partial.has(other));
  }
  assert.notEqual((await deletionApprovalTokens(matches,{...versions,A:4})).get(hash),tokens.get(hash));
  assert.notEqual((await deletionApprovalTokens({a:hash,z:hash},versions)).get(hash),tokens.get(hash));
});

test('preview snapshots stay frozen, including pending-deletion versions and exclusion of a reversed removal',async()=>{
  const hash=await statementMatch(expense);
  const state={tombstones:{one:2,two:3,undone:2},deletedImportMatches:{one:hash,undone:hash},undoRestorableIds:{undone:2},
    pendingDeletedEntries:[{...expense,id:'two'}]};
  const captured=await captureDeletionReview(state);
  state.tombstones.one=4;delete state.tombstones.two;state.deletedImportMatches.one='e'.repeat(64);
  assert.equal(captured.manualDeletionVersions.one,2);
  assert.deepEqual(Object.keys(captured.manualDeletionMatches).sort(),['one','two']);
  assert.equal(captured.approvalTokens.get(hash),await digest('one:2\ntwo:3'));
});

test('changed removal versions invalidate individual and surplus selections; unchecked rows never become approved by refresh',async()=>{
  const rows=readRows('Date,Description,Amount\n'+Array(3).fill(date+',Tea room,-4.70').join('\n'));
  const match=await statementMatch(expense);
  const make=version=>prepareImport(rows,[],'overlap',{deletedImportMatches:{earlier:match},tombstones:{earlier:version}});
  const preview=await make(2);
  assert.deepEqual(preview.map(r=>r.selected),[false,true,true]); // one removal accounts for only one line
  preview[0].selected=true;
  preview[1].selected=false;
  preview[2].category='Gifts';
  const updated=await make(4);
  updated.forEach((row,i)=>retainReviewedRow(row,preview[i]));
  assert.deepEqual(updated.map(r=>r.selected),[false,false,false]);
  assert.ok(updated.every(row=>row.removalReviewChanged && !bulkSelectable(row)));
  assert.ok(updated.every(row=>row.previewDeletionToken===updated[0].previewDeletionToken));
  assert.notEqual(preview[0].previewDeletionToken,updated[0].previewDeletionToken);
  assert.equal(updated[2].category,'Gifts');
  updated[2].selected=true; // an individual choice only applies to this reviewed set
  const incomplete=await make(undefined);
  incomplete.forEach((row,i)=>retainReviewedRow(row,updated[i]));
  assert.ok(incomplete.every(row=>row.missingRemovalVersion && !row.selected));
});

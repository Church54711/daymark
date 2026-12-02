import test from 'node:test';
import assert from 'node:assert/strict';
import {bulkSelectable,categoryHistory,copyMapping,layoutSignature,parseMoney,parseDate,parseCSV,mapTable,parseOFX,prepareImport,pdfTable,readDelimited,decodeStatement,mappingError,suggestCategory} from '../web/statement-parser.js';
import {receiptStatus} from '../web/imports.js';
import {reviewPlaidRows} from '../web/plaid.js';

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
  const bank = reviewPlaidRows(first,[],state);
  for (const group of [file,bank]) {
    assert.equal(group[0].selected,false);assert.equal(group[0].removed,true);
    assert.equal(group[1].selected,false);assert.equal(group[1].blocked,true);
    assert.equal(group[2].selected,true);
  }
  assert.deepEqual(file.filter(bulkSelectable).map(row=>row.id),[undone.id]);
  assert.deepEqual(bank.map(row=>row.locked),[true,true,false]);
  assert.equal(bank[2].entry.id,undone.id);
});

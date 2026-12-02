import test from 'node:test';
import assert from 'node:assert/strict';
import {parseMoney,parseDate,parseCSV,mapTable,parseOFX,prepareImport,pdfTable,readDelimited,decodeStatement,mappingError,suggestCategory} from '../web/statement-parser.js';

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

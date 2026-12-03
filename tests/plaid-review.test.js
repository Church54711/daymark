import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewPlaidRows,plaidImportSelection} from '../web/plaid.js';
import {expenseCategoryKeys} from '../web/ledger-ui.js';

const row=(id,label,category,amountCents=475)=>({id,label,category,amountCents,kind:'expense',date:'2026-04-01'});
test('Plaid uses merchant history, then supplied categories, then merchant-name hints',()=>{
  const entries=[
    {...row('old','Little Café','Client lunches'),date:'2026-01-01'},
    {...row('tie1','Mini Mart','shopping'),date:'2026-01-02'},
    {...row('tie2','Mini Mart','other'),date:'2026-01-03'},
  ];
  const imported=[row('a','LITTLE CAFÉ','dining'),row('b','Mini Mart','groceries'),row('c','Jasmine milk tea','other')];
  const reviewed=reviewPlaidRows(imported,entries);
  assert.deepEqual(reviewed.map(r=>r.categoryText),['Client lunches','Groceries','Coffee & tea']);
  assert.equal(imported[0].category,'dining');
  const [existing]=reviewPlaidRows([row('tie1','Mini Mart','travel')],entries);
  assert.equal(existing.categoryText,'Shopping');
  assert.equal(existing.locked,true);
});
test('an explicitly selected transfer credit imports as income; editing unselected rows never adds them',()=>{
  const transfer={...row('t','Transfer from savings','other',10000),kind:'income',transfer:true};
  const expense=row('e','Grocer','groceries');
  const rows=reviewPlaidRows([transfer,expense],[]);
  assert.equal(rows[0].categoryText,'Income');
  assert.equal(rows[0].selected,false);
  rows[1].categoryText='Coffee & tea';
  assert.deepEqual(plaidImportSelection(rows,expenseCategoryKeys()).map(e=>e.category),['coffee']);
  rows[0].selected=true;rows[1].selected=false;
  assert.deepEqual(plaidImportSelection(rows,[]).map(e=>[e.id,e.kind,e.category]),[['t','income','income']]);
});
test('Plaid custom category edits validate and preserve stable transaction identity',()=>{
  const rows=reviewPlaidRows([row('a','Clay shop','shopping'),row('b','Pottery class','fun')],[]);
  rows[0].categoryText='Studio materials'; rows[1].categoryText='studio materials';
  assert.deepEqual(plaidImportSelection(rows,expenseCategoryKeys()).map(e=>[e.id,e.category]),[['a','Studio materials'],['b','Studio materials']]);
  rows[0].categoryText=' income ';
  assert.throws(()=>plaidImportSelection(rows,expenseCategoryKeys()),/expense category.*Clay shop/);
  rows[0].selected=false;
  assert.equal(plaidImportSelection(rows,expenseCategoryKeys()).length,1);
});

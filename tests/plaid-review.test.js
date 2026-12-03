import test from 'node:test';
import assert from 'node:assert/strict';
import {capturePlaidReview,refreshPlaidReview,reviewPlaidRows,plaidImportSelection,submitPlaidSelection} from '../web/plaid.js';
import {expenseCategoryKeys} from '../web/ledger-ui.js';
import {statementMatch} from '../web/statement-parser.js';

const row=(id,label,category,amountCents=475)=>({id,label,category,amountCents,kind:'expense',date:'2026-04-01'});
test('Plaid uses merchant history, then supplied categories, then merchant-name hints',async()=>{
  const entries=[
    {...row('old','Little Café','Client lunches'),date:'2026-01-01'},
    {...row('tie1','Mini Mart','shopping'),date:'2026-01-02'},
    {...row('tie2','Mini Mart','other'),date:'2026-01-03'},
  ];
  const imported=[row('a','LITTLE CAFÉ','dining'),row('b','Mini Mart','groceries'),row('c','Jasmine milk tea','other')];
  const reviewed=await reviewPlaidRows(imported,entries);
  assert.deepEqual(reviewed.map(r=>r.categoryText),['Client lunches','Groceries','Coffee & tea']);
  assert.equal(imported[0].category,'dining');
  const [existing]=await reviewPlaidRows([row('tie1','Mini Mart','travel')],entries);
  assert.equal(existing.categoryText,'Shopping');
  assert.equal(existing.locked,true);
});
test('an explicitly selected transfer credit imports as income; editing unselected rows never adds them',async()=>{
  const transfer={...row('t','Transfer from savings','other',10000),kind:'income',transfer:true};
  const expense=row('e','Grocer','groceries');
  const rows=await reviewPlaidRows([transfer,expense],[]);
  assert.equal(rows[0].categoryText,'Income');
  assert.equal(rows[0].selected,false);
  rows[1].categoryText='Coffee & tea';
  assert.deepEqual(plaidImportSelection(rows,expenseCategoryKeys()).map(e=>e.category),['coffee']);
  rows[0].selected=true;rows[1].selected=false;
  assert.deepEqual(plaidImportSelection(rows,[]).map(e=>[e.id,e.kind,e.category]),[['t','income','income']]);
});
test('Plaid custom category edits validate and preserve stable transaction identity',async()=>{
  const rows=await reviewPlaidRows([row('a','Clay shop','shopping'),row('b','Pottery class','fun')],[]);
  rows[0].categoryText='Studio materials'; rows[1].categoryText='studio materials';
  assert.deepEqual(plaidImportSelection(rows,expenseCategoryKeys()).map(e=>[e.id,e.category]),[['a','Studio materials'],['b','Studio materials']]);
  rows[0].categoryText=' income ';
  assert.throws(()=>plaidImportSelection(rows,expenseCategoryKeys()),/expense category.*Clay shop/);
  rows[0].selected=false;
  assert.equal(plaidImportSelection(rows,expenseCategoryKeys()).length,1);
});

test('Plaid reserves exact deletions first and explains each other deletion once',async()=>{
  const tea=row('exact','Tea shop','coffee'),hash=await statementMatch(tea);
  const state={entries:[],deletedImportMatches:{exact:hash,'imp-previous':hash},tombstones:{exact:4,'imp-previous':2}};
  for(const order of [['p1','p2','p3','exact'],['exact','p1','p2','p3']]){
    const review=await capturePlaidReview(order.map(id=>({...tea,id})),state);
    const rows=Object.fromEntries(review.rows.map(r=>[r.entry.id,r]));
    assert.equal(rows.exact.locked,true);
    assert.equal(rows.p1.possibleRemoval,true);
    assert.equal(rows.p1.selected,false);
    assert.equal(rows.p1.locked,false);
    assert.deepEqual([rows.p2.selected,rows.p3.selected],[true,true]);
  }
});

test('Plaid binds individual selections to only the matching deletion versions actually reviewed',async()=>{
  const tea=row('plaid-tea','Tea shop','coffee');
  const other=row('plaid-market','Market','groceries',1900);
  const state={entries:[],pendingDeletedEntries:[{...tea,id:'imp-tea'}],deletedImportMatches:{'imp-market':await statementMatch(other)},tombstones:{'imp-tea':2,'imp-market':3}};
  const review=await capturePlaidReview([tea,other],state);
  assert.deepEqual(review.rows.map(r=>r.selected),[false,false]);
  let imported;
  const client={snapshot:()=>state,importEntries:async (rows,opts)=>{imported={rows,opts};return rows.length;}};
  assert.equal(await submitPlaidSelection(client,review,[],'Bank'),0);
  assert.equal(imported,undefined);
  review.rows[0].selected=true;
  assert.equal(await submitPlaidSelection(client,review,expenseCategoryKeys(),'Bank'),1);
  assert.deepEqual(imported.rows.map(e=>e.id),['plaid-tea']);
  assert.deepEqual({...imported.opts.manualDeletionMatches},{'imp-tea':await statementMatch(tea)});
  assert.deepEqual({...imported.opts.manualDeletionVersions},{'imp-tea':2});
});

test('Plaid requires a fresh preview on added, removed, version-changed or incomplete matching evidence',async()=>{
  const tea=row('plaid-tea','Tea shop','coffee'),hash=await statementMatch(tea);
  const full={entries:[],deletedImportMatches:{prior:hash},tombstones:{prior:3}};
  const empty={entries:[]}, incomplete={...full,tombstones:{}};
  for(const [before,after] of [[empty,full],[full,empty],[full,{...full,tombstones:{prior:5}}],[empty,incomplete]]){
    const review=await capturePlaidReview([tea],before);
    review.rows[0].selected=true;
    const client={snapshot:()=>after,importEntries:()=>assert.fail('stale approval was accepted')};
    await assert.rejects(submitPlaidSelection(client,review,[],'Bank'),{code:'IMPORT_DELETIONS_CHANGED'});
  }
  const review=await capturePlaidReview([tea],incomplete);
  assert.equal(review.rows[0].incomplete,true);
  assert.equal(review.rows[0].locked,true);
  assert.equal(review.rows[0].selected,false);
  const undone=await capturePlaidReview([tea],{...full,undoRestorableIds:{prior:3}});
  assert.equal(undone.rows[0].selected,true);
});

test('Plaid refreshes durable state after a transactional race and resets every affected choice',async()=>{
  const tea=row('tea','Tea shop','coffee'), hash=await statementMatch(tea);
  const second={...tea,id:'second-tea'};
  const credit={...row('credit','Refund','income',2000),kind:'income',reviewCredit:true};
  const unchecked=row('skipped','Market','groceries',8000);
  const source=[tea,second,credit,unchecked];
  let cached={entries:[],deletedImportMatches:{prior:hash},tombstones:{prior:3}},durable=cached;
  let refreshed=0;
  const client={
    refreshCache:async()=>{await Promise.resolve();cached=durable;refreshed++;},
    snapshot:()=>cached,
    importEntries:async()=>{
      durable={...cached,tombstones:{prior:5}};
      throw Object.assign(new Error('Deletion changed in another window'),{code:'IMPORT_DELETIONS_CHANGED'});
    }
  };
  const {review}=await refreshPlaidReview(client,source);
  assert.deepEqual(review.rows.map(r=>r.selected),[false,true,false,true]);
  review.rows[0].selected=true;
  review.rows[1].categoryText='Team breakfast';
  review.rows[2].selected=true;
  review.rows[3].selected=false;
  await assert.rejects(submitPlaidSelection(client,review,expenseCategoryKeys(),'Bank'),{code:'IMPORT_DELETIONS_CHANGED'});
  assert.equal(cached.tombstones.prior,3);
  const {review:updated}=await refreshPlaidReview(client,source,review);
  assert.equal(cached.tombstones.prior,5);
  assert.equal(refreshed,3);
  assert.deepEqual(updated.rows.map(r=>r.selected),[false,false,true,false]);
  assert.equal(updated.rows[1].categoryText,'Team breakfast');
  assert.equal(updated.rows[1].removalChanged,true);
});

test('a removed tombstone never silently rechecks a prior Plaid selection',async()=>{
  const tea=row('tea','Tea shop','coffee');
  const state={entries:[],deletedImportMatches:{prior:await statementMatch(tea)},tombstones:{prior:2}};
  const review=await capturePlaidReview([tea],state);
  review.rows[0].selected=true;
  const {review:updated}=await refreshPlaidReview({snapshot:()=>({entries:[]})},[tea],review);
  assert.equal(updated.rows[0].locked,false);
  assert.equal(updated.rows[0].selected,false);
  assert.equal(updated.rows[0].removalChanged,true);
});

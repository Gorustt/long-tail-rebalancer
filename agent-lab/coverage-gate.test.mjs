import test from 'node:test';
import assert from 'node:assert/strict';
import {evidenceGate} from './coverage-gate.mjs';
const make=()=>evidenceGate({asset:'fictional-A',required:['snapshot','risk']});
test('E06a resolver-only early stop cannot count as completed research',()=>{
 const g=make();assert.deepEqual(g.next(0),{action:'resolve'});
 g.resolve('fictional-A');g.record('fictional-A','snapshot','verified');
 assert.equal(g.receipt().status,'incomplete');assert.deepEqual(g.receipt().missing,['risk']);
 assert.deepEqual(g.next(1),{action:'research',kind:'risk'});
});
test('E05 outage is explicit partial evidence, not a retry or zero',()=>{
 const g=make();g.resolve('fictional-A');g.record('fictional-A','snapshot','verified');g.record('fictional-A','risk','unavailable');
 assert.deepEqual(g.next(2),{action:'synthesize'});assert.equal(g.receipt().status,'partial');
 assert.deepEqual(g.receipt().unavailable,['risk']);
 assert.throws(()=>g.record('fictional-A','risk','verified'));
});
test('wrong identity, unrequested capability and premature reads fail closed',()=>{
 const g=make();assert.throws(()=>g.resolve('fictional-B'));assert.throws(()=>g.record('fictional-A','risk','verified'));
 g.resolve('fictional-A');assert.throws(()=>g.record('fictional-B','risk','verified'));
 assert.throws(()=>g.record('fictional-A','flow','verified'));
});
test('reserve last step for synthesis and reject a complete claim if budget runs out',()=>{
 const g=make();g.resolve('fictional-A');g.record('fictional-A','snapshot','verified');
 assert.deepEqual(g.next(3),{action:'fallback'});assert.equal(g.receipt().status,'incomplete');
 assert.deepEqual(g.next(4),{action:'fallback'});
});
test('all requested evidence complete; all unavailable remains unavailable',()=>{
 for(const status of ['verified','unavailable']){
  const g=make();g.resolve('fictional-A');for(const k of ['snapshot','risk'])g.record('fictional-A',k,status);
  assert.equal(g.receipt().status,status==='verified'?'complete':'unavailable');
 }
});
test('untrusted plan cannot widen the allowed capability set or step cap',()=>{
 for(const required of [[],['raw_http'],['risk','risk']])assert.throws(()=>evidenceGate({asset:'fictional-A',required}));
 assert.throws(()=>evidenceGate({asset:'fictional-A',required:['risk'],maxSteps:5}));
});

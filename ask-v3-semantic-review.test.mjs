import test from 'node:test';
import assert from 'node:assert/strict';
import {semanticReviewPacket} from './scripts/ask-v3-semantic-review.mjs';
const secrets=['fixture-private-chat-credential','fixture-private-market-credential'];
const fact={asset:{id:'fixture'},capability:'history',window:'30d',text:'Global listing sampled change: -5%.',source:{url:'https://www.coingecko.com/en/api',retrievedAt:'2026-12-09T00:00:00Z',cached:false}};
const result={answerMode:'grounded-ai',answer:'The sampled price declined by -5%. [F1]',evidence:[fact],gaps:[]};
test('semantic review includes rendered answer and bounded public fact with citation identity',()=>{
  const p=semanticReviewPacket({...result,headers:{authorization:secrets[0]},rawProvider:'private payload'},secrets);
  assert.equal(p.answer,result.answer);
  assert.deepEqual(p.facts.map(f=>[f.id,f.asset,f.capability,f.window]),[[1,'cg:fixture','history','30d']]);
  assert.doesNotMatch(JSON.stringify(p),/authorization|private payload|fixture-private/);
});
test('semantic review refuses credential leakage, unknown source, and oversize text',()=>{
  for(const value of [secrets[0],Buffer.from(secrets[1]).toString('base64'),'Bearer private-value','https://example.invalid/?key=private','api_key: private','x'.repeat(4001)]){
    assert.equal(semanticReviewPacket({...result,answer:value},secrets),null);
  }
  assert.equal(semanticReviewPacket({...result,evidence:[{...fact,text:secrets[1]}]},secrets),null);
  assert.equal(semanticReviewPacket({...result,evidence:[{...fact,source:{...fact.source,url:'https://example.invalid'}}]},secrets),null);
  assert.equal(semanticReviewPacket(result,[]),null);
});
test('semantic review permits conceptual answers without evidence, not unavailable or unbounded outputs',()=>{
  assert.deepEqual(semanticReviewPacket({answerMode:'general-ai',answer:'Liquidity is ease of trading.'},secrets)?.facts,[]);
  assert.equal(semanticReviewPacket({...result,answerMode:'unavailable'},secrets),null);
  assert.equal(semanticReviewPacket({...result,evidence:Array(25).fill(fact)},secrets),null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// Execute the actual V3 rendering function from the dashboard; no network or DOM.
const app=readFileSync(new URL('./src/dashboard/site/app.js',import.meta.url),'utf8');
const begin=app.indexOf('  function renderV3Evidence(b) {');
const end=app.indexOf('  async function askAiConversation(q) {',begin);
assert.ok(begin>=0&&end>begin);
const context=vm.createContext({esc:v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))});
vm.runInContext(app.slice(begin,end),context);
const render=context.renderV3Evidence;
const source={url:'https://www.coingecko.com/en/api',endpoint:'/coins/example',retrievedAt:'2026-12-09T01:15:48Z'};
test('V3 evidence keeps one provenance row for every numbered fact, even shared endpoints',()=>{
  const html=render({evidence:[{text:'Price $5',source},{text:'Volume $20',source:{...source,cached:true}}]});
  assert.match(html,/<strong>F1<\/strong> Price \$5/);
  assert.match(html,/<strong>F2<\/strong> Volume \$20/);
  assert.equal((html.match(/href=/g)||[]).length,2);
  assert.match(html,/Retrieved 2026-12-09T01:15:48Z/);
  assert.match(html,/Cache read 2026-12-09T01:15:48Z/);
});
test('V3 evidence escapes text and refuses unapproved links',()=>{
  const html=render({evidence:[{text:'<img src=x onerror=alert(1)>',source:{url:'https://www.coingecko.com.evil.invalid/',endpoint:'<script>'}}]});
  assert.doesNotMatch(html,/<img|<script|href=/);
  assert.match(html,/&lt;img/);
  assert.match(html,/&lt;script&gt;/);
});
test('V3 evidence handles absent source and empty results',()=>{
  assert.equal(render({}), '');
  assert.match(render({evidence:[{text:'A fact'}]}),/F1.*time unavailable/);
  assert.doesNotMatch(render({evidence:[{text:'A fact'}]}),/href=/);
});

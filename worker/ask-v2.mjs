// Experimental Ask pipeline. Model chooses an intent, never market values or a route URL.
export const intents = ['overview','price','risk','entry','movement','exit','compare'];
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const filler = new Set('tolong please cek check koin coin token harga price data ini itu this that dia info on di solana'.split(' '));
const fold = s => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
export function validMint(s) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  let val=0n, n=0;
  for(const c of s) val=val*58n+BigInt(B58.indexOf(c));
  for(;val;val>>=8n)n++;
  return n+(s.match(/^1*/)[0].length)===32;
}
const patterns = [
 ['movement', /\b(?:kenapa|mengapa|why)\b[\s\S]*\b(?:naik|turun|drop(?:ped)?|rise|rose|fall|fell|up|down)\b|\b(?:naik|turun)\s+karena\b|\b(?:rise|rose|fall|fell|drop|dropped)\s+because\b/iu],
 ['compare', /\b(?:bandingkan|bandingin|dibanding|compare|versus|vs)\b/iu],
 ['exit', /\b(?:bisa jual|mau keluar|kapan (?:jual|keluar)|can i (?:sell|exit)|exit check)\b/iu],
 ['risk', /\b(?:risiko|risks?|holder|holders|aman|safe|honeypot)\b/iu],
 ['entry', /\b(?:(?:layak|pantas) (?:di\s*)?beli|worth buying|good entry|should i buy)\b/iu],
 ['price', /\b(?:berapa harga|what(?:’s|'s| is) the price|price of|riwayat harga|price history)\b/iu],
];
function intentFor(q) { return patterns.find(([,re])=>re.test(q))?.[0]; }
function mentions(q,s) {
  const escaped=fold(s).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('(?:^|[^\\p{L}\\p{N}_])'+escaped+'(?![\\p{L}\\p{N}_])','u').test(fold(q));
}
function literal(q,s) {
  return typeof s==='string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47}$/u.test(s) &&
   !s.split(/\s+/).some(w=>filler.has(fold(w))) && mentions(q,s) &&
   (!/^[A-Za-z0-9]{32,}$/.test(s) || (validMint(s)&&q.includes(s)));
}
function fallback(q) {
  const exact=q.match(/^(?:tolong\s+|please\s+)?(?:cek|check|overview(?: of)?|berapa harga|price of)\s+(?:(?:koin|token|coin)\s+)?(\$?[\p{L}\p{N}._-]+)(?:\s+(?:di|on) solana)?[?.!]*$/iu)?.[1]
    ?? q.match(/^\$?([\p{L}\p{N}._-]+)[?.!]*$/u)?.[1];
  return exact ? [exact.replace(/^\$/,'')] : [];
}
const windowFor = q => /\b(?:24\s*(?:h|jam|hours?)|hari ini|today)\b/i.test(q) ? '24h'
 : /\b(?:1\s*(?:h|jam|hours?))\b/i.test(q) ? '1h' : /\b(?:7\s*(?:d|hari|days?))\b/i.test(q) ? '7d'
 : /\b(?:30\s*(?:d|hari|days?))\b/i.test(q) ? '30d' : null;
export async function readPlan(q, model) {
  const explicit=q.trim();
  if(/^cg:[a-z0-9][a-z0-9-]{0,95}$/.test(explicit)) return {intent:'overview',subjects:[explicit],window:null,chain:null};
  if(validMint(explicit)) return {intent:'overview',subjects:[explicit],window:null,chain:'solana'};
  if (/\b(?:ca|mint|contract(?: address)?|alamat kontrak)\s*[:=]/i.test(q)
      && !q.match(/\b(?:ca|mint|contract(?: address)?|alamat kontrak)\s*[:=]\s*([A-Za-z0-9]+)(?![.\u2026])(?=\s|$)/i)?.slice(1).some(validMint))
    return null;
  let draft;
  try { draft=await model?.(q); } catch { /* deterministic fallback */ }
  const known=intentFor(q) ?? (/^(?:tolong\s+|please\s+)?(?:cek|check|overview)\b/i.test(q) ? 'overview' : undefined);
  let intent=known ?? (intents.includes(draft?.intent) ? draft.intent : 'overview');
  // Never let a model or an inferred keyword generate an entry verdict.
  if(intent==='entry' && known!=='entry') intent='overview';
  const proposed=Array.isArray(draft?.subjects) && draft.subjects.length<=2 ? draft.subjects : [];
  const refs=[...new Set([...q.matchAll(/(?<![\p{L}\p{N}])(?:cg:[a-z0-9][a-z0-9-]{0,95}|[1-9A-HJ-NP-Za-km-z]{32,44})(?![\p{L}\p{N}])/gu)].map(m=>m[0]).filter(x=>x.startsWith('cg:')||validMint(x)))];
  if(refs.length>(intent==='compare'?2:1)) return null;
  const clean=[...new Map(proposed.filter(s=>literal(q,s)).map(s=>[fold(s),s])).values()];
  const explicitSet=new Set(refs.map(fold));
  const inferred=(clean.length?clean:fallback(q).filter(s=>literal(q,s))).filter(x=>!explicitSet.has(fold(x)));
  const subjects=(refs.length && intent!=='compare' ? refs : [...refs,...inferred])
    .sort((a,b)=>fold(q).indexOf(fold(a))-fold(q).indexOf(fold(b)));


  if(subjects.length!==(intent==='compare'?2:1)) return null;
  return {intent,subjects,window:windowFor(q),chain:/\bsolana\b/i.test(q)?'solana':null,reader:clean.length?'model':refs.length?'explicit':'fallback'};
}
export async function ask(question, {model,resolve,research,planned,synthesize}) {
  if(typeof question!=='string'||!question.trim()||question.length>500)
    return {status:'invalid_question',answer:'Masukkan pertanyaan yang bisa gue cek.'};
  const plan=planned ?? await readPlan(question,model);
  if(!plan) return {status:'clarify',answer:'Token mana yang mau lo cek? Kirim nama, jaringan, atau mint lengkap.'};
  const entities=[];
  for(const subject of plan.subjects){
    let hit;
    try { hit=await resolve(subject,plan.chain); }
    catch { return {status:'unavailable',answer:'CoinGecko belum berhasil dicek. Gue belum bisa memastikan tokennya.'}; }
    if(hit?.status==='ambiguous') return {status:'ambiguous',plan,candidateIndex:entities.length,candidates:hit.candidates,answer:'Ada lebih dari satu token yang cocok. Pilih yang lo maksud.'};
    if(hit?.status==='not_found') return {status:'not_found',answer:'Belum ada kecocokan di pencarian CoinGecko. Coba nama atau mint lengkap.'};
    if(hit?.status!=='verified'||!hit.entity?.id) return {status:'unavailable',answer:'Identitas token belum bisa diverifikasi.'};
    entities.push(hit.entity);
  }
  if(plan.intent==='compare'&&new Set(entities.map(e=>e.mint?'solana:'+e.mint:'listing:'+e.id)).size!==entities.length)
    return {status:'clarify',answer:'Dua nama itu merujuk ke aset dan cakupan data yang sama. Sebutkan token lain yang mau dibandingkan.'};
  let record;
  try { record=await research(plan,entities,question); }
  catch { return {status:'unavailable',answer:'Token ditemukan, tapi data CoinGecko belum berhasil diambil.'}; }
  const {facts=[],gaps=[]}=record??{};
  const receipt={reader:plan.reader||'explicit',entities:entities.map(({id,mint,name})=>({id,mint:mint||null,name}))};
  const evidence=facts.filter(f=>f?.text&&f?.source?.url&&f?.source?.retrievedAt);
  const name=entities.map(e=>e.name??e.id).join(' dan ');
  if(!evidence.length) return {status:'no_data',receipt,intent:plan.intent,answer:['Belum ada bukti CoinGecko yang cukup untuk menjawab soal '+name+'.',...gaps].join('\n'),gaps};
  const lead=(record.lead && ['overview','entry'].includes(plan.intent) ? record.lead : plan.intent==='movement'
   ? (/\b(?:why|because|rise|drop|fell|fall)\b/i.test(question)&&!/\b(?:kenapa|mengapa|karena|naik|turun)\b/i.test(question)
       ? 'Here’s what the pools show for '+name+'. This doesn’t establish what caused the move.'
       : 'Ini yang terlihat untuk '+name+'. Aktivitas pool saja belum membuktikan penyebab perubahan harga.')
   : plan.intent==='compare'&&new Set(entities.map(e=>Boolean(e.mint))).size>1
      ? 'Ini data '+name+'. Satu memakai cakupan DEX Solana dan satu memakai listing global; angkanya tidak bisa dibandingkan langsung.'
      : 'Ini yang bisa dicek untuk '+name+'.');
  const fallback=[lead,...evidence.map(f=>f.text),...(gaps.length?['Sebagian data belum tersedia: '+gaps.join(', ')+'.']:[])].join('\n');
  let narrative=null;
  if(synthesize) { try { narrative=await synthesize({question,plan,entities,evidence,gaps}); } catch { /* safe evidence fallback */ } }
  return {status:gaps.length?'partial':'ok',receipt,intent:plan.intent,answer:narrative||fallback, ...(synthesize?{answerMode:narrative?'grounded-ai':'evidence-fallback'}:{}),evidence,gaps,
    ...(plan.intent==='overview'&&Array.isArray(record.followups)?{followups:record.followups}:{}),
    ...(plan.intent==='entry'&&record.verdict?{verdict:record.verdict}:{})};
}

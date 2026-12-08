// Render only sourced market observations. Never substitute FDV for market cap.
const number=(x)=>typeof x==='number'&&Number.isFinite(x)?x:
  typeof x==='string'&&/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(x)&&Number.isFinite(Number(x))?Number(x):null;
const usd=(x)=>'$'+Intl.NumberFormat('en-US',x>=1000
 ?{notation:'compact',maximumFractionDigits:2}:x<1&&x>0
 ?{maximumSignificantDigits:5}:{maximumFractionDigits:2}).format(x);
const clean=(x)=>typeof x==='string'?x.replace(/[^\p{L}\p{N} ._-]/gu,'').trim().slice(0,44):'';

export function tokenOverview(entity,raw,{onchain,source}){
 const fields=onchain ? raw?.data?.attributes : raw?.[entity.id];
 if(!fields||(onchain&&fields.address!==entity.mint))return null;
 const price=number(onchain?fields.price_usd:fields.usd);
 if(price===null||price<=0)return null;
 const vol=number(onchain?fields.volume_usd?.h24:fields.usd_24h_vol);
 const cap=number(onchain?fields.market_cap_usd:fields.usd_market_cap);
 const reserve=onchain?number(fields.total_reserve_in_usd):null;
 const change=onchain?null:number(fields.usd_24h_change);
 const name=clean(entity.name)||clean(entity.id)||'Token';
 const ticker=clean(entity.symbol||fields.symbol).toUpperCase();
 const title=name+(ticker&&ticker!==name.toUpperCase()?' ('+ticker+')':'')+(onchain?' di Solana':'');
 const facts=[{text:'Harga '+usd(price)+(change!==null
   ? ' · 24 jam: '+(change>=0?'+':'')+change.toFixed(2)+'%.':'.'),source}];
 const indicators=[];
 if (vol!==null&&vol>=0)indicators.push('Volume 24 jam '+usd(vol));
 if (cap!==null&&cap>0)indicators.push('Market cap '+usd(cap));
 if (reserve!==null&&reserve>=0)indicators.push('Cadangan pool yang tercatat '+usd(reserve));
 if (indicators.length)facts.push({text:indicators.join(' · ')+'.',source});
 if (reserve!==null&&reserve>=0)
   facts.push({text:'Cadangan ini memberi konteks likuiditas, tapi bukan jumlah yang bisa lo jual. Volume total juga tidak menunjukkan apakah beli atau jual yang dominan.',source});
 return {lead:title+' · Snapshot CoinGecko',facts,gaps:[
   ...(cap===null||cap<=0?['market cap tidak dilaporkan']:[]),
   ...(vol===null||vol<0?['volume 24 jam tidak dilaporkan']:[]),
   ...(onchain&&(reserve===null||reserve<0)?['cadangan pool tidak dilaporkan']:[]),
 ],followups:onchain?[
  {label:'Kenapa harganya bergerak?',question:'Kenapa harga '+entity.mint+' naik atau turun?'},
  {label:'Cek risiko',question:'Cek risiko '+entity.mint},
  {label:'Cek bukti penjualan',question:'Exit check for '+entity.mint},
 ]:[{label:'Riwayat 7 hari',question:'Riwayat harga cg:'+entity.id+' 7 hari'}]};
}

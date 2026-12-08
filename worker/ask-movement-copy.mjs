const english=(q)=>/\b(?:why|because|rise|drop|fell|fall|buying|selling)\b/i.test(q)&&!/\b(?:kenapa|mengapa|karena|naik|turun|beli|jual)\b/i.test(q);
const usd=(n)=>'$'+Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(n);
const sign=(x)=>(x>0?'+':'')+x+'%';
export function explainPricePools(m,q){
 const changes=m.rows.filter(x=>x.status==='ok'&&Number.isFinite(x.change)).map(x=>x.change);
 const en=english(q);
 const range=changes.length?changes.map(sign).join(', '):'—';
 if(en)return 'Checked '+m.window+' in '+changes.length+' matching Solana pools (same quote token): '+range+
  '. This is pool-level price change, not a whole-market move.';
 return 'Dalam '+m.window+', harga di '+changes.length+' pool Solana yang sebanding berubah '+range+
  '. Ini perubahan harga di pool yang dicek, bukan seluruh pasar.';
}
export function explainTradeSample(f,window,q){
 const en=english(q);
 const range=new Date(f.firstAt).toISOString().slice(11,16)+'–'+new Date(f.lastAt).toISOString().slice(11,16)+' UTC';
 const cacheNote=f.cached ? (en?' Cached sample.':' Sampel dari cache.'):'';
 if(en)return 'One pool’s '+window+' swap sample ('+range+'): '+f.buys+' buys worth '+usd(f.buyUsd)+', '+f.sells+' sells worth '+usd(f.sellUsd)+
  '. These are swaps, not unique traders. The sample may not cover the entire window.'+cacheNote;
 return 'Sampel swap satu pool untuk '+window+' ('+range+'): '+f.buys+' beli senilai '+usd(f.buyUsd)+' dan '+f.sells+' jual senilai '+usd(f.sellUsd)+
  '. Ini jumlah swap, bukan jumlah pembeli atau penjual unik. Sampel belum tentu mencakup seluruh periode.'+cacheNote;
}

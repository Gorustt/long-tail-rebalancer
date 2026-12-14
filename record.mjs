// A clean, anonymous Chrome tab recording of the public site. Capture only the content viewport.
import {chromium} from 'playwright'
import fs from 'node:fs'
import {setTimeout as wait} from 'node:timers/promises'
const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome'})
const url='https://daily-gecko.workspace-ma-0770.chatgpt.site/#changes'
const page=await browser.newPage({viewport:{width:1440,height:708},deviceScaleFactor:4/3,permissions:['clipboard-write']})
page.setDefaultTimeout(9500)
const loc=s=>typeof s==='string'?page.locator(s).first():s
const feed=page.waitForResponse(r=>r.url().endsWith('/api/edition'),{timeout:30000})
await page.goto(url)
const d=await (await feed).json()
await loc('#refresh:enabled').waitFor()
await page.evaluate(()=>document.fonts.ready)
await loc('.changes button').waitFor()
const record={url,checked:new Date(d.checked),failed:d.failed,frames:[],mouse:[],clicks:[],scenes:[]}
const cdp=await page.context().newCDPSession(page)
fs.mkdirSync('/tmp/footage',{recursive:true})
let start=Date.now(),x=1040,y=244
const now=()=>(Date.now()-start)/1000
cdp.on('Page.screencastFrame',({data,metadata,sessionId})=>{
 const i=record.frames.length
 record.frames.push(metadata.timestamp-start/1000)
 fs.writeFileSync('/tmp/footage/'+String(i).padStart(5,'0')+'.png',Buffer.from(data,'base64'))
 cdp.send('Page.screencastFrameAck',{sessionId}).catch(()=>{})
})
async function mark(s){
 const content=await page.locator('dialog[open]').count()?await page.innerText('article'):(await page.innerText('#page')).slice(0,1100)
 record.scenes.push({time:now(),s,content})
 console.log(s,now(),content.slice(0,90))
}
const at=async t=>wait(Math.max(0,(t-now())*1000))
async function move(t,X,Y,dur=.86){
 await at(t-dur)
 const a=x,b=y,begin=now()
 for(let i=1;i<=28;i++){
  await at(begin+dur*i/28)
  const f=.5-.5*Math.cos(Math.PI*i/28)
  x=a+(X-a)*f;y=b+(Y-b)*f
  await page.mouse.move(x,y)
  record.mouse.push([now(),x,y])
 }
}
async function target(t,selector,click=true,rx=.5,ry=.5){
 const l=loc(selector)
 await at(t-1.08)
 let q=await l.boundingBox()
 if(!q||q.y<0||q.y+q.height>708){
  await l.scrollIntoViewIfNeeded()
  q=await l.boundingBox()
 }
 await move(t,q.x+q.width*rx,q.y+q.height*ry)
 if(click){
  await wait(120)
  record.clicks.push(now())
  await page.mouse.down();await wait(75);await page.mouse.up();await wait(390)
 }
}
async function scroll(t,pixels){
 await at(t)
 for(let i=0;i<32;i++){
  await page.mouse.wheel(0,pixels*(Math.cos(i*Math.PI/32)-Math.cos((i+1)*Math.PI/32))/2)
  await wait(30)
 }
 await wait(300)
}
async function close(t){
 await at(t)
 await page.keyboard.press('Escape')
 await wait(260)
}
const nav=(t,name)=>target(t,'nav a[href="#'+name+'"]')
await page.mouse.move(x,y)
start=Date.now()
record.mouse.push([0,x,y])
await cdp.send('Page.startScreencast',{format:'png',everyNthFrame:1,maxWidth:1920,maxHeight:944})
try{
 await mark('Liquidity')
 await target(3.8,'.changes button',false,.85)
 await target(6.8,'.changes button',true,.68)
 await mark('Evidence')
 await move(9,905,223)
 await target(12.3,'#copy')
 await mark('Copied')
 await move(14,916,455)
 await scroll(15,294)
 await mark('Concentration')
 await move(19,904,470)
 await close(23.3)
 await nav(25,'brief')
 await mark('Brief')
 await move(29.7,1137,604,1.5)
 await target(33.5,'.primary')
 await mark('Breadth')
 await move(36.5,900,435)
 await scroll(37.8,443)
 await mark('Solana activity')
 await close(43.2)
 await nav(45,'radar')
 await mark('Momentum')
 await target(48.1,'.radar button',false,.64)
 await target(51.6,'[data-value="volume"]')
 await mark('Turnover')
 await target(55.8,'.radar button',true,.34)
 await mark('Category')
 await move(59,911,292)
 await scroll(61.5,220)
 await mark('Leaders')
 await close(68)
 await nav(70,'discovery')
 await mark('Discovery')
 const rows=page.locator('.pools button')
 const list=await rows.allTextContents()
 const i=list.findIndex((s,n)=>s.includes('×')&&d.radar.rows.some(r=>r.infoAt&&r.top!=null&&s.includes(r.mint.slice(0,4)+'…'+r.mint.slice(-4))))
 const j=i>=0?i:Math.max(0,list.findIndex(s=>s.includes('×')))
 await target(73.3,rows.nth(j),false,.67)
 await target(76.2,rows.nth(j),true,.63)
 await mark('Pace')
 await move(79.4,912,357)
 await scroll(83,238)
 await mark('Risk')
 await move(87,908,446)
 await close(89)
 await target(90.7,'[data-value="recent"]')
 await mark('Newest')
 await target(94.1,'.pools button',true,.67)
 await mark('New pool')
 await close(98.2)
 await nav(100,'changes')
 await target(102.1,'[data-value="volume"]')
 await mark('Volumes')
 await target(106,'.changes button',true,.62)
 await mark('Rolling')
 await move(108.6,915,290)
 await close(111.3)
 await target(113.1,'#sources')
 await mark('Sources')
 await move(114.8,904,323)
 await close(116.6)
 await nav(117.6,'brief')
 await mark('Close')
 await at(120.2)
}finally{
 await cdp.send('Page.stopScreencast')
 fs.writeFileSync('recording.json',JSON.stringify(record,null,1))
 await browser.close()
}

// Browser integration checks with fixed sample sessions (no private logs).
// Requires Google Chrome; WMAD_HEADED=1 opens visible test windows.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
process.env.WMAD_NO_UPDATE_CHECK = '1';
const { DemoWatcher } = require('../src/demo');
const { createServer } = require('../src/server');
const screenshots = process.env.WMAD_SCREENSHOTS;
async function screenshot(page, name) {
  if (!screenshots) return;
  fs.mkdirSync(screenshots, { recursive: true });
  await page.screenshot({ path: path.join(screenshots, name + '.png') });
}
const checks=[];
const check=(name)=>{checks.push(name);console.log('PASS',name)};
const sessions = [
 {key:'claude:one', id:'one', agent:'claude',project:'claude-project',status:'thinking',stage:{n:2,total:12,name:'Planning'}},
 {key:'codex:two', id:'two', agent:'codex',project:'codex-project',status:'waiting'},
 {key:'gemini:three', id:'three', agent:'gemini',project:'gemini-project',status:'tool',activity:'Read: index.js'},
 {key:'claude:done', id:'done', agent:'claude',project:'finished-project',status:'done'},
 {key:'codex:sub', id:'sub', agent:'codex',project:'sub-project',status:'thinking',subagent:true,task:'修正集字交付文件並重傳 Taiga'},
].map(s=>({...s,lastEventAt:Date.now(),turnStartedAt:Date.now()-1000,cwd:'/demo/'+s.project}));
async function stable(page){
 await page.waitForFunction(()=>typeof office!=='undefined' && office?.framesShown>4);
 await page.evaluate(s=>{window.__events?.close();onData({now:Date.now(),sessions:s})},sessions);
}
// Hovers a person, then moves the mouse over its extra label row and name
// tag (centre, both edges, and diagonally across): the hover and its tooltip
// must hold the whole way.
async function labelHover(page,key){
 // only this person, seated, so nobody else's labels or walk get in the way
 await page.evaluate(s=>onData({now:Date.now(),sessions:s}),sessions.filter(s=>s.key===key));
 await page.waitForFunction(k=>office.people.size===1&&office.people.get(k)&&!office.people.get(k).path.length&&office.people.get(k).mode==='work',key,{timeout:30000});
 const box=await page.evaluate(()=>{const r=office.canvas.getBoundingClientRect();return {x:r.left,y:r.top}});
 const h=await page.evaluate(k=>office.hit.find(x=>x.key===k)||null,key);
 assert.ok(h,`${key} is drawn`);
 await page.mouse.move(box.x+(h.x0+h.x1)/2,box.y+h.y1-4);
 await page.waitForFunction(k=>office.hoverKey===k&&tipKey===k,key);
 const drawn=await page.evaluate(k=>{
  const ctx=office.ctx,rects=[];let cur=null;const ob=office.bubble,orr=office.roundRect;
  office.bubble=function(q,at){cur=q.key;try{return ob.call(this,q,at)}finally{cur=null}};
  office.roundRect=function(x,y,w,hh,...rest){
   if(cur===k){const m=ctx.getTransform(),d=office.dpr;rects.push({x:(m.a*x+m.e)/d,w:w*m.a/d,y:(m.d*y+m.f)/d,h:hh*m.d/d})}
   return orr.call(this,x,y,w,hh,...rest);
  };
  try{office.frame(performance.now())}finally{office.bubble=ob;office.roundRect=orr}
  return {rects:rects.sort((a,b)=>a.y-b.y),hit:office.hit.find(x=>x.key===k)};
 },key);
 const [name,row]=drawn.rects;
 const mid=(r)=>r.y+r.h/2;
 const cx=(drawn.hit.x0+drawn.hit.x1)/2;
 const points=[[cx,mid(row)],[cx,mid(name)],[cx,name.y+3],
  [row.x+3,mid(row)],[row.x+row.w-3,mid(row)],[name.x+3,mid(name)],[name.x+name.w-3,mid(name)],[name.x+3,name.y+3]];
 // diagonally from the row's left end to the name tag's right end
 for(let i=0;i<=8;i++)points.push([row.x+3+(name.x+name.w-row.x-6)*i/8,mid(row)+(mid(name)-mid(row))*i/8]);
 const seen=[];
 for(const [x,y] of points){
  await page.mouse.move(box.x+x,box.y+y);
  await page.waitForTimeout(40);
  seen.push(await page.evaluate(()=>({hover:office.hoverKey,tip:tipKey,shown:document.getElementById('tip').style.display})));
 }
 await page.mouse.move(1,1);
 const wide=Math.max(name.w,row.w)>drawn.hit.x1-drawn.hit.x0;
 return {held:seen.every(v=>v.hover===key&&v.tip===key&&v.shown==='block'),covered:drawn.hit.y0<=name.y,wide};
}
// Two neighbours, the second placed just behind the first: a body lying
// between the first one's labels and head belongs to its owner (nothing of
// the first is drawn there), and every drawn label belongs to the person it
// labels. Walking is paused while the mouse moves.
async function neighbourHover(page){
 const keys=['claude:one','codex:two'];
 await page.evaluate(s=>onData({now:Date.now(),sessions:s}),sessions.filter(s=>keys.includes(s.key)));
 await page.waitForFunction(ks=>office.people.size===2&&ks.every(k=>{const p=office.people.get(k);return p&&!p.path.length&&p.mode==='work'}),keys,{timeout:30000});
 const box=await page.evaluate(()=>{const r=office.canvas.getBoundingClientRect();return {x:r.left,y:r.top}});
 const plan=await page.evaluate(ks=>{
  const [ka,kb]=ks,A=office.people.get(ka),B=office.people.get(kb);
  window.__saved={x:B.x,y:B.y,step:office.step};office.step=()=>{};
  const ctx=office.ctx;
  // m: a margin, since the mouse lands on whole pixels
  const inside=(h,x,y,m=0)=>x>=h.x0-m&&x<=h.x1+m&&y>=h.y0-m&&y<=h.y1+m;
  const measure=()=>{
   let head=null;const ob=office.bubble;
   office.bubble=function(q,at){if(q.key===ka){const m=ctx.getTransform();head=(m.d*at.y+m.f)/office.dpr}return ob.call(this,q,at)};
   try{office.frame(performance.now())}finally{office.bubble=ob}
   const hit=office.hit.map(h=>({...h}));
   const owner=(x,y)=>{for(let i=hit.length-1;i>=0;i--)if(inside(hit[i],x,y))return hit[i].key;return null};
   const labels=hit.filter(h=>h.label),la=labels.filter(h=>h.key===ka);
   // what one box from A's widest label down to its head used to cover
   const u={x0:Math.min(...la.map(h=>h.x0)),x1:Math.max(...la.map(h=>h.x1)),y0:Math.min(...la.map(h=>h.y0)),y1:head};
   const body=hit.find(h=>h.key===kb&&!h.label),own=hit.find(h=>h.key===ka&&!h.label);
   let gap=null;
   for(let y=Math.max(u.y0,body.y0)+3;y<=Math.min(u.y1,body.y1)-3&&!gap;y+=2)for(let x=Math.max(u.x0,body.x0)+3;x<=Math.min(u.x1,body.x1)-3;x+=2){
    if(labels.some(h=>inside(h,x,y,3))||inside(own,x,y,3))continue;
    if(owner(x,y)===kb){gap={x,y,want:kb};break;}
   }
   const pills=[];
   for(const h of labels)for(const [x,y] of [[(h.x0+h.x1)/2,(h.y0+h.y1)/2],[h.x0+4,(h.y0+h.y1)/2],[h.x1-4,(h.y0+h.y1)/2]])
    if(!labels.some(o=>o.key!==h.key&&inside(o,x,y,3)))pills.push({x,y,want:h.key});
   return {gap,pills};
  };
  // try spots behind and beside A until B's body crosses the space under A's labels
  for(let dy=-0.5;dy>=-2.5;dy-=0.25)for(let dx=-1.5;dx<=1.5;dx+=0.25){
   B.x=A.x+dx;B.y=A.y+dy;
   const m=measure();
   if(m.gap)return m;
  }
  return measure();
 },keys);
 const got=[];
 try{
  for(const pt of [...(plan.gap?[plan.gap]:[]),...plan.pills]){
   await page.mouse.move(box.x+pt.x,box.y+pt.y);
   await page.waitForTimeout(40);
   got.push({...pt,hover:await page.evaluate(()=>office.hoverKey)});
  }
 }finally{
  await page.mouse.move(1,1);
  await page.evaluate(k=>{const B=office.people.get(k),s=window.__saved;B.x=s.x;B.y=s.y;office.step=s.step;delete window.__saved},keys[1]);
 }
 await stable(page);
 return {gap:!!plan.gap,pills:new Set(plan.pills.map(p=>p.want)).size,wrong:got.filter(g=>g.hover!==g.want)};
}
async function openSettings(page) {
 if (!(await page.locator('#settingsMenu').getAttribute('open') !== null)) await page.click('#settingsMenu > summary');
}
async function badges(target){
 return target.evaluate(()=>{
  const found=[];const original=office.agentBadge;
  office.agentBadge=function(a,...rest){found.push(a.short);return original.call(this,a,...rest)};
  office.frame(performance.now());office.agentBadge=original;return found;
 });
}
async function drawnLogos(target) {
 await target.waitForFunction(()=>Object.values(OFFICE_AGENT_BADGES).every(b=>b.image.complete&&b.image.naturalWidth>0));
 return target.evaluate(()=>{
  const found=new Set();const ctx=office.ctx;const original=ctx.drawImage;
  ctx.drawImage=function(img,...args){
   for(const [key,badge] of Object.entries(OFFICE_AGENT_BADGES)) if(img===badge.image) found.add(key);
   return original.call(this,img,...args);
  };
  try {office.frame(performance.now());} finally {ctx.drawImage=original;}
  return [...found].sort();
 });
}
(async()=>{
 const watcher = new DemoWatcher().start();
 const server = createServer(watcher, { demo: true, privacy: false });
 await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
 const base = `http://127.0.0.1:${server.address().port}`;
 let browser;
 const errors=[];
 try {
  const translations = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/i18n.js'), 'utf8'), translations);
  const keys = Object.keys(translations.window.I18N.en).sort();
  for (const lang of Object.values(translations.window.I18N)) assert.deepEqual(Object.keys(lang).sort(), keys);
  check('all nine languages provide every UI string');
  browser=await chromium.launch({headless:process.env.WMAD_HEADED !== '1',channel:'chrome',ignoreDefaultArgs:['--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding'],args:['--window-size=1280,960']});
  const context=await browser.newContext({viewport:{width:1280,height:960},locale:'en-US'});
  await context.addInitScript(sessions=>{
   window.EventSource=class {constructor(){window.__events=this;setTimeout(()=>{if(!this.closed)this.onmessage?.({data:JSON.stringify({now:Date.now(),sessions})})},0)}close(){this.closed=true}};
   window.__notifications=[];
   window.Notification=class {static permission='granted';constructor(title,options){window.__notifications.push({title,options})}};
  },sessions);
  context.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
  const page=await context.newPage();await page.goto(base);await stable(page);
  assert.equal(await page.locator('h1 [data-t]').innerText(),'What are my agents doing');
  assert.equal(await page.locator('#showAgent').isChecked(),true);
  assert.deepEqual([...new Set(await badges(page))].sort(),['Cl','Cx','G']);
  assert.deepEqual(await drawnLogos(page),['claude','codex','gemini']);
  assert.equal(await page.locator('#agentLegend img').evaluateAll(imgs=>imgs.length===4&&imgs.every(img=>img.complete&&img.naturalWidth>0)),true);
  const readable=await page.evaluate(async()=>{const r=await fetch('/assets/agents/codex.svg');const c=document.createElement('canvas');c.width=c.height=20;const x=c.getContext('2d');x.drawImage(OFFICE_AGENT_BADGES.codex.image,0,0,20,20);return {type:r.headers.get('content-type'),px:x.getImageData(10,2,1,1).data[3]>0,url:office.canvas.toDataURL().length>100};});
  assert.deepEqual(readable,{type:'image/svg+xml',px:true,url:true});
  check('all local provider badges load and draw in 2D and the legend; SVG keeps the canvas readable');
  await openSettings(page);await page.check('#showSub');
  assert.equal((await badges(page)).length,5);
  check('2D badges identify all three providers and subagents without duplicate activity badges');
  const seatGap=await page.evaluate(()=>{
   const now=Date.now();
   const mk=(key,extra)=>({key,id:key.split(':')[1],agent:key.split(':')[0],project:key,status:'tool',lastEventAt:now,startedAt:now,...extra});
   office.update([
    mk('claude:parent',{startedAt:now-4000}),
    mk('claude:fill1',{startedAt:now-3000}),mk('gemini:fill2',{startedAt:now-2000}),
    mk('codex:child',{startedAt:now-1000,subagent:true,parentId:'parent',spawnedBy:'claude'}),
   ]);
   const seat=(k)=>office.plan.desks[office.deskOf.get(k)].seat;
   const a=seat('claude:parent'),b=seat('codex:child');
   return Math.hypot(a.x-b.x,a.y-b.y);
  });
  await page.evaluate(s=>onData({now:Date.now(),sessions:s}),sessions);
  assert.ok(seatGap<3,`subagent sits ${seatGap.toFixed(2)} from its parent`);
  check('a subagent takes the free desk nearest its parent');
  const offDesk=await page.evaluate(()=>{
   const now=Date.now();
   const mk=(i,status)=>({key:`claude:off${i}`,id:`off${i}`,agent:'claude',project:'p',status,lastEventAt:now-i,startedAt:now});
   office.update([...Array(10)].map((_,i)=>mk(i,i%2?'done':'idle')));
   const seats=office.plan.desks.map(d=>d.seat);
   let onDesk=0,badStay=0;
   for(let round=0;round<40;round++) for(const p of office.people.values()){
    p.path=[];p.until=0;office.wander(p,Date.now());
    if(p.poi&&seats.some(q=>Math.hypot(q.x-p.poi.x,q.y-p.poi.y)<0.05)) onDesk++;
    if(p.poi&&!(p.poi.bed?p.stay===Infinity:p.poi.pair?p.stay>=15000&&p.stay<=30000:p.stay>=30000&&p.stay<=90000)) badStay++;
   }
   return {onDesk,badStay,offDuty:office.offDuty};
  });
  assert.deepEqual(offDesk,{onDesk:0,badStay:0,offDuty:3});
  check('done and idle agents never take a desk, linger 30-90s (games 15-30s, the bed until woken); past the wanderer cap they count as not shown');
  const paired=await page.evaluate(()=>{
   const original={people:office.people,pois:office.plan.pois};
   const [a,b]=['a','b'].map(key=>({key,mode:'wander',s:{status:'done'},x:1,y:1,path:[],until:0,placeOnArrive:true}));
   const spots=pair=>office.plan.pois.filter(q=>q.pair===pair).map(q=>({...q,taken:null}));
   const pp=spots('pp');
   const fb=spots('fb');
   const desk=office.plan.desks[0];
   const near={x:desk.seat.x+0.3,y:desk.seat.y,act:'window',taken:null};
   const lounge={x:office.plan.W-1,y:office.plan.D-1,act:'couch',taken:null};
   try{
    office.people=new Map([[a.key,a]]);office.plan.pois=pp;
    office.wander(a,Date.now());const solo=!a.poi&&pp.every(q=>!q.taken);
    office.people.set(b.key,b);lounge.taken='b';b.poi=lounge;b.until=Infinity;office.wander(a,Date.now());
    const claimed=pp.includes(a.poi)&&pp.includes(b.poi)&&a.poi!==b.poi&&a.poi.taken==='a'&&b.poi.taken==='b'&&!lounge.taken;
    b.path=[{x:3,y:2}];const waiting=!office.pairPlaying('pp')&&office.stateOf(a).act===null;
    b.path=[];b.x=b.poi.x;b.y=b.poi.y;
    const playing=office.pairPlaying('pp')&&office.stateOf(a).act==='pingpong';
    office.release(a);const left=!b.poi&&pp.every(q=>!q.taken);
    a.poi=null;b.poi=null;a.until=0;b.until=0;a.path=[];b.path=[];
    office.plan.pois=fb;office.wander(a,Date.now());const foosball=fb.includes(a.poi)&&fb.includes(b.poi)&&a.poi!==b.poi;
    office.release(a);a.until=0;a.path=[];office.people=new Map([[a.key,a]]);
    office.plan.pois=[near,lounge];office.wander(a,Date.now());const away=a.poi===lounge;
    return {solo,claimed,waiting,playing,left,foosball,away};
   }finally{office.people=original.people;office.plan.pois=original.pois;}
  });
  assert.deepEqual(paired,{solo:true,claimed:true,waiting:true,playing:true,left:true,foosball:true,away:true});
  check('paired games need two free agents (one may leave a lounge spot), start on arrival, end together, and off-duty stops avoid desks');
  const bed=await page.evaluate(()=>{
   const original={people:office.people,pois:office.plan.pois,random:Math.random,now:Date.now};
   const plan=office.plan;const spot=plan.pois.find(q=>q.bed);
   // On screen straight below the foosball table, and clear of the furniture
   // around it for every team size.
   const fb=plan.props.find(q=>q.t==='foosball');
   const below=!!spot&&!!fb&&Math.abs((spot.x-spot.y)-((fb.x+0.8)-(fb.y+0.4)))<0.7&&spot.y>fb.y+0.8;
   const hit=(a,b)=>a.x<b.x+b.w&&b.x<a.x+a.w&&a.y<b.y+b.d&&b.y<a.y+a.d;
   const size={pingpong:[2.6,1.4],foosball:[1.6,0.8],booth:[1.4,1.4],vending:[0.75,0.75],plant:[0.4,0.4]};
   const clear=[1,5,9,14,20,30].every(n=>{
    const pl=office.buildPlan(n);const b=pl.props.find(q=>q.t==='bed');
    const inside=b.x>0.2&&b.y>0&&b.x+b.w<pl.OW&&b.y+b.d<pl.D&&b.y+b.d>pl.D-0.05; // flush with the front edge
    return inside&&b.w>=2.2&&b.d>=1.1&&pl.props.every(q=>!size[q.t]||!hit(b,{x:q.x-(q.t==='plant'?0.2:0),y:q.y-(q.t==='plant'?0.2:0),w:size[q.t][0],d:size[q.t][1]}));
   });
   const belowFoosball=below&&clear;
   const lounge={x:plan.W-1,y:plan.D-1,act:'couch',taken:null};
   const bedSpot={...spot,taken:null};
   const now=Date.now();Date.now=()=>now; // fixed clock for the 30-minute boundary
   const a={key:'a',mode:'wander',s:{status:'done',lastEventAt:now},x:1,y:1,path:[],until:0,placeOnArrive:true};
   const b={key:'b',mode:'wander',s:{status:'idle',lastEventAt:now},x:1,y:1,path:[],until:0,placeOnArrive:true};
   try{
    office.people=new Map([[a.key,a]]);office.plan.pois=[bedSpot];
    office.wander(a,now);const freshStaysUp=!a.poi&&!bedSpot.taken;
    a.s={status:'done',lastEventAt:now-30*60_000};office.wander(a,now);const under30=!a.poi;
    Math.random=()=>0;
    a.s={status:'done',lastEventAt:now-30*60_000-1};office.plan.pois=[lounge,bedSpot];
    office.wander(a,now);const drowsyDone=a.poi===bedSpot&&a.stay===Infinity;
    office.people.set(b.key,b);office.wander(b,now);const shared=b.poi===lounge;
    office.release(b);b.until=0;b.path=[];
    const notPartner=office.partner(b)===undefined;
    const lies=office.stateOf(a).pose==='lie';
    office.step(0.016);const stays=a.until===Infinity&&a.poi===bedSpot;
    office.release(a);a.until=0;a.path=[];
    a.s={status:'idle',lastEventAt:now};office.wander(a,now);const idle=a.poi===bedSpot;
    a.path=[];a.s={status:'done',lastEventAt:Date.now()};office.wander(a,Date.now());
    const woke=a.poi!==bedSpot&&!bedSpot.taken;
    return {belowFoosball,freshStaysUp,under30,drowsyDone,shared,notPartner,lies,stays,idle,woke};
   }finally{office.people=original.people;office.plan.pois=original.pois;Math.random=original.random;Date.now=original.now;}
  });
  assert.deepEqual(bed,{belowFoosball:true,freshStaysUp:true,under30:true,drowsyDone:true,shared:true,notPartner:true,lies:true,stays:true,idle:true,woke:true});
  const toWork=await page.evaluate(()=>{
   const now=Date.now();const spot=office.plan.pois.find(q=>q.bed);
   const mk=(status,t)=>({key:'claude:nap',id:'nap',agent:'claude',project:'p',status,lastEventAt:t,startedAt:now});
   office.update([mk('done',now-40*60_000)]);const p=office.people.get('claude:nap');
   p.path=[];p.until=0;office.wander(p,now);const asleep=p.poi===spot;
   office.update([mk('thinking',now)]);
   return {asleep,atDesk:p.mode==='work'&&!!p.desk,freed:!spot.taken&&!p.poi};
  });
  assert.deepEqual(toWork,{asleep:true,atDesk:true,freed:true});
  check('the bed sits below the foosball table against the front edge, clear of furniture at every team size, and is only for agents idle or done 30+ minutes, one at a time and never pulled into games; they lie there until their status changes');
  const deskless=await page.evaluate(()=>{
   const now=Date.now();
   office.plan.fixed=true;office.plan.desks=office.plan.desks.slice(0,1);office.deskOf.clear();
   office.update([1,2,3].map(i=>({key:`codex:w${i}`,id:`w${i}`,agent:'codex',project:'p',status:'tool',lastEventAt:now,startedAt:now+i})));
   return office.offDuty;
  });
  assert.equal(deskless,2);
  check('working sessions without a desk in a fixed plan count as not shown');
  await page.reload();await stable(page);
  assert.deepEqual(await page.evaluate(()=>[office.label({title:'tg2082-sql',project:'okcloud',agent:'claude'}),office.label({project:'okcloud',agent:'claude'})]),['tg2082-sql','okcloud']);
  check('name tags show the session name, falling back to the project folder');
  const hold=await page.evaluate(()=>{
   const p=[...office.people.values()][0];
   p.path=[{x:p.x+3,y:p.y}];p.leaving=false;
   const x0=p.x;office.hoverKey=p.key;office.step(0.3);
   const held={moved:p.x!==x0,pose:office.stateOf(p).pose,path:p.path.length};
   office.hoverKey=null;office.holdKey=p.key;office.step(0.3);const pinnedMoved=p.x!==x0;
   p.leaving=true;office.step(0.3);const leavingMoved=p.x!==x0;
   p.leaving=false;office.holdKey=null;office.step(0.3);
   return {...held,pinnedMoved,leavingMoved,resumed:p.x!==x0};
  });
  assert.deepEqual(hold,{moved:false,pose:'stand',path:1,pinnedMoved:false,leavingMoved:true,resumed:true});
  check('a hovered or pinned walker stops in place and resumes; leaving people are never held');
  for(const key of ['claude:one','codex:sub']){
   const r=await labelHover(page,key);
   assert.deepEqual(r,{held:true,covered:true,wide:true},key);
  }
  await stable(page);
  assert.deepEqual(await neighbourHover(page),{gap:true,pills:2,wrong:[]});
  const cards=await page.evaluate(()=>{const f=(k,m)=>card(state.data.sessions.find(s=>s.key===k),Date.now(),m);return {stage:f('claude:one'),list:f('codex:sub'),tip:f('codex:sub','tooltip')}});
  assert.match(cards.stage,/Stage 2\/12 · Planning/);
  assert.equal(cards.list.includes('class="task"'),false);
  assert.match(cards.tip,/<div class="task">Task: 修正集字交付文件並重傳 Taiga<\/div>/);
  assert.equal(await page.evaluate(()=>OfficeTaskLabel('修正集字交付文件並重傳 Taiga')),'修正集字交…');
  check('2D: the stage row and a subagent task sit between bubble and name, hover holds across both rows, a body under a neighbour\'s labels stays its owner\'s, and only the tooltip shows the full task');
  const chips=await page.evaluate(()=>{
   const n=[...document.querySelectorAll('#summary .chip b')].map(b=>+b.textContent);
   const present=state.data.sessions.filter(s=>s.alive!==false&&(state.showSub||!s.subagent)).length;
   return {count:n.length,sum:n.reduce((a,b)=>a+b,0),present};
  });
  assert.equal(chips.count,4);assert.equal(chips.sum,chips.present);
  check('four summary chips add up to the sessions present');
  await page.click('#viewSeg [data-v=guide]');
  assert.equal(await page.locator('#officeWrap').isVisible(),false);
  assert.match(await page.locator('main .guide').textContent(),/Done vs Idle/);
  await page.waitForTimeout(1200);assert.equal(await page.locator('main .guide').count(),1);
  await openSettings(page);await page.selectOption('#langSel','zh-TW');
  assert.match(await page.locator('main .guide').textContent(),/Done 和 Idle 的差別/);
  await openSettings(page);await page.selectOption('#langSel','auto');
  await page.click('#viewSeg [data-v=office]');await stable(page);
  assert.equal(await page.locator('#officeWrap').isVisible(),true);
  check('guide tab renders, survives refreshes, follows language and switches back');
  const deleg=await page.evaluate(()=>{
   const now=Date.now();
   const base=state.data.sessions;
   const p=(over)=>({key:'claude:dp',id:'dp',agent:'claude',project:'deleg',alive:true,lastEventAt:now,startedAt:now,...over});
   const feed=(over)=>onData({now:Date.now(),sessions:[...base,p(over)]});
   const n0=window.__notifications.length;
   feed({status:'thinking'});feed({status:'tool',delegating:2});
   const seated=office.deskOf.has('claude:dp');
   const n1=window.__notifications.length;
   feed({status:'done'});const n2=window.__notifications.length;
   feed({status:'thinking'});feed({status:'waiting'});const n3=window.__notifications.length;
   feed({status:'tool',delegating:1});feed({status:'waiting'});const n4=window.__notifications.length;
   feed({status:'tool',delegating:2,reply:'all set',turnStartedAt:now-3600_000,lastEventAt:now});
   return {seated,first:n1-n0,again:n2-n1,waiting:n3-n2,fromDeleg:n4-n3};
  });
  assert.deepEqual(deleg,{seated:true,first:1,again:0,waiting:1,fromDeleg:1});
  await page.click('#viewSeg [data-v=list]');
  const card=page.locator('.card[data-key="claude:dp"]');
  assert.match(await card.locator('.act').innerText(),/waiting for 2 subagents/);
  assert.equal(await card.locator('.r').innerText(),'all set');
  assert.equal(await page.locator('section',{has:card}).locator('h2').evaluate(h=>h.textContent.startsWith(L.working)),true);
  await page.evaluate(()=>{const now=Date.now();onData({now,sessions:[...state.data.sessions.filter(s=>s.key!=='claude:dp'),{key:'claude:dp',id:'dp',agent:'claude',project:'deleg',alive:true,status:'tool',delegating:1,bgTasks:2,reply:'polling',lastEventAt:now,startedAt:now}]});});
  assert.match(await card.locator('.act').innerText(),/waiting for 1 subagent · waiting for 2 background tasks/);
  assert.equal(await card.locator('.r').innerText(),'polling');
  await page.evaluate(s=>onData({now:Date.now(),sessions:s}),sessions);
  await page.click('#viewSeg [data-v=office]');await stable(page);
  check('a parent waiting on subagents keeps its desk, counts as working and notifies once');
  const fit=async()=>page.evaluate(()=>({scroll:document.documentElement.scrollHeight<=innerHeight,office:document.getElementById('office').getBoundingClientRect().height,legendBottom:document.getElementById('agentLegend').getBoundingClientRect().bottom,inner:innerHeight}));
  let f=await fit();
  assert.equal(f.scroll,true);assert.ok(f.office>560,`office ${f.office}px should fill a 960px window`);assert.ok(f.legendBottom<=f.inner);
  await page.setViewportSize({width:1280,height:600});await page.waitForTimeout(200);
  f=await fit();assert.equal(f.scroll,true);assert.ok(f.office>=300);
  await page.setViewportSize({width:560,height:700});await page.waitForTimeout(200);
  await openSettings(page);
  const panelBottom=await page.evaluate(()=>document.getElementById('settingsPanel').getBoundingClientRect().bottom<=innerHeight&&document.documentElement.scrollHeight<=innerHeight);
  assert.equal(panelBottom,true);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1280,height:960});await page.waitForTimeout(200);
  check('office view fills the window without a page scrollbar; settings panel stays on screen');
  await openSettings(page);await page.uncheck('#showAgent');assert.equal((await badges(page)).length,0);
  assert.equal(await page.locator('#agentLegend').isVisible(),false);
  await page.reload();await stable(page);assert.equal(await page.locator('#showAgent').isChecked(),false);
  await openSettings(page);await page.check('#showAgent');check('badge toggle hides markers and legend and persists across reload');
  await page.click('#qualSeg [data-v=high]');
  await page.waitForFunction(()=>officeKind==='high:office'&&office?.loaded&&office.framesShown>4,{},{timeout:30000});
  assert.deepEqual([...new Set(await badges(page))].sort(),['Cl','Cx','G']);
  await screenshot(page, 'office-3d');
  assert.deepEqual(await drawnLogos(page),['claude','codex','gemini']);
  check('3D renders the same provider badges');
  for(const key of ['claude:one','codex:sub']){
   const r=await labelHover(page,key);
   assert.deepEqual(r,{held:true,covered:true,wide:true},key);
  }
  await stable(page);
  assert.deepEqual(await neighbourHover(page),{gap:true,pills:2,wrong:[]});
  check('3D: hover holds from the stage or task row up to the name tag, and each label or body belongs to its owner');
  const other=await context.newPage();await other.goto(base);await stable(other);
  await openSettings(page);await page.click('#agentSeg [data-v=codex]');await other.waitForFunction(()=>state.agent==='codex');
  await openSettings(other);await other.click('#agentSeg [data-v=all]');await page.waitForFunction(()=>state.agent==='all');
  await other.close();await page.bringToFront();await page.keyboard.press('Escape');
  await page.waitForFunction(()=>office?.framesShown>4,{},{timeout:30000});
  check('preferences synchronize between open tabs in both directions');
  assert.equal(await page.locator('#pipBtn').count(),0);
  assert.equal(await page.evaluate(async()=>(await fetch('/popout.js')).status),404);
  check('the pop-out feature is gone');
  // Scheduler: 5fps on a timer while calm, 30fps on rAF while lively or woken.
  const rate=await page.evaluate(()=>new Promise(r=>{
   let n=0,rafs=0;const f=office.frame,ra=window.requestAnimationFrame;
   // A residual 3D camera glide would wake the scheduler; hold the view still.
   const cu=office.controls&&office.controls.update;if(cu)office.controls.update=()=>false;
   office.frame=function(t){n++;return f.call(this,t)};
   window.requestAnimationFrame=(cb)=>{rafs++;return ra(cb)};
   const dts=[];const st=office.step;office.step=function(dt){dts.push(dt);return st.call(this,dt)};
   office.lively=()=>false;office.activeUntil=0;
   setTimeout(()=>{n=0;rafs=0;dts.length=0;setTimeout(()=>{
    const calm={frames:n,rafs,dt:dts.slice(1).reduce((x,y)=>x+y,0)/Math.max(1,dts.length-1)};
    office.lively=()=>true;n=0;
    setTimeout(()=>{
     const lively=n;office.lively=()=>false;office.activeUntil=0;
     setTimeout(()=>{
      n=0;office.root.dispatchEvent(new PointerEvent('pointermove',{bubbles:true}));
      setTimeout(()=>{
       const woken=n;n=0;
       Object.defineProperty(document,'hidden',{get:()=>true,configurable:true});document.dispatchEvent(new Event('visibilitychange'));
       setTimeout(()=>{const hidden=n;delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));
        delete office.frame;delete office.step;delete office.lively;window.requestAnimationFrame=ra;if(cu)delete office.controls.update;
        r({calm,lively,woken,hidden});},700);
      },500);
     },1300);
    },1000);
   },2000);},400);
  }));
  assert.ok(rate.calm.frames>=7&&rate.calm.frames<=12,`calm drew ${rate.calm.frames} frames in 2s`);
  assert.ok(rate.calm.rafs<=rate.calm.frames+3,`calm made ${rate.calm.rafs} rAF calls for ${rate.calm.frames} frames`);
  assert.ok(rate.calm.dt>0.15&&rate.calm.dt<=0.25,`calm step dt ${rate.calm.dt}`);
  assert.ok(rate.lively>=24&&rate.lively<=32,`lively drew ${rate.lively} frames in 1s`);
  assert.ok(rate.woken>=11,`pointer wake drew ${rate.woken} frames in 0.5s`);
  assert.equal(rate.hidden,0);
  const live=await page.evaluate(()=>{
   const saved=[...office.people.values()].map(p=>({p,path:p.path,poi:p.poi,until:p.until}));
   const cat=office.cat.path;office.cat.path=[];
   for(const x of saved){x.p.path=[];x.p.until=Infinity;}
   for(const q of office.plan.pois)if(q.pair)q.__t=q.taken,q.taken=null;
   const still=office.lively();
   const p=saved[0].p;p.path=[{x:p.x+1,y:p.y}];const walk=office.lively();p.path=[];
   const pp=office.plan.pois.filter(q=>q.pair==='pp');const [a,b]=[saved[0].p,saved[1]?.p];
   let game=null;if(b){pp[0].taken=a.key;pp[1].taken=b.key;const sa={poi:a.poi,mode:a.mode,x:a.x,y:a.y},sb={poi:b.poi,mode:b.mode,x:b.x,y:b.y};a.poi=pp[0];b.poi=pp[1];a.mode=b.mode='wander';a.x=pp[0].x;a.y=pp[0].y;b.x=pp[1].x;b.y=pp[1].y;game=office.lively();Object.assign(a,sa);Object.assign(b,sb);pp[0].taken=pp[1].taken=null;}
   for(const q of office.plan.pois)if(q.pair)q.taken=q.__t;
   for(const x of saved){x.p.path=x.path;x.p.poi=x.poi;x.p.until=x.until;}office.cat.path=cat;
   return {still,walk,game};
  });
  assert.deepEqual(live,{still:false,walk:true,game:true});
  // A walk spanning several waypoints in one long calm step keeps true speed.
  const stride=await page.evaluate(()=>{
   const p=[...office.people.values()][0];const save={x:p.x,y:p.y,path:p.path,mode:p.mode,poi:p.poi,until:p.until};
   p.x=1;p.y=1;p.path=[{x:1.1,y:1},{x:1.2,y:1},{x:1.6,y:1}];p.mode='work';const hover=office.hoverKey,hold=office.holdKey;
   office.hoverKey=office.holdKey=null;
   try{office.step(0.25);return p.x;}finally{Object.assign(p,save);office.hoverKey=hover;office.holdKey=hold;}
  });
  assert.ok(Math.abs(stride-1.525)<0.01,`walked to ${stride}`);
  check('animation drops to 5fps on a timer while calm, runs 30fps while lively or woken, keeps walking speed, and stops while hidden');
  const batched=await page.evaluate(()=>{
   office.frame(performance.now());
   const meshes=[];office.room.traverse(o=>{if(o.isMesh)meshes.push(o)});
   const inRoom=(o)=>{for(let x=o;x;x=x.parent)if(x===office.room)return true;return false};
   const scr=[...office.screens.values()][0];
   return {calls:office.gl.info.render.calls,meshes:meshes.length,batches:office.batches.length,
    screens:[...office.screens.values()].every(inRoom),ball:inRoom(office.ball),rods:office.rods.every(inRoom),
    leds:office.blinkers.every(b=>inRoom(b.m)),screenOwnMaterial:!!scr&&!meshes.some(m=>m!==scr&&m.material===scr.material),
    window:meshes.some(m=>m.material===office.windowMat)};
  });
  assert.ok(batched.calls<300,`${batched.calls} draw calls`);assert.ok(batched.meshes<200,`${batched.meshes} meshes`);assert.ok(batched.batches>10);
  assert.deepEqual({...batched,calls:0,meshes:0,batches:0},{calls:0,meshes:0,batches:0,screens:true,ball:true,rods:true,leds:true,screenOwnMaterial:true,window:true});
  const rebuilt=await page.evaluate(()=>{
   const seat=office.plan.desks[0].seat;const h0=office.surfaceBelow(seat.x,seat.y,0.75);
   const old=[...office.batches];let disposed=0;for(const g of old)g.addEventListener('dispose',()=>disposed++);
   office.builtPlan=null;office.frame(performance.now());
   return {seatHeight:h0>0.3&&h0<0.75,disposed:disposed===old.length,rebatched:office.batches.length===old.length&&office.batches.every(g=>!old.includes(g))};
  });
  assert.deepEqual(rebuilt,{seatHeight:true,disposed:true,rebatched:true});
  // A plan rebuilt without a foosball table drops the old rods, and a frame
  // that throws anyway does not stop the loop (the office used to freeze).
  const survives=await page.evaluate(()=>new Promise(r=>{
   const plan=office.plan;office.plan={...plan,props:plan.props.filter(q=>q.t!=='foosball')};
   const add=office.build;office.build=function(){add.call(this);this.plan=plan};
   office.builtPlan=null;office.frame(performance.now());office.build=add;
   const noRods=office.rods==null;
   const f=office.frame,errs=[],log=console.error;let calls=0,thrown=0;
   console.error=(...a)=>errs.push(a);
   office.frame=function(t){calls++;if(thrown<3){thrown++;throw new Error('boom')}return f.call(this,t)};
   office.wake(1000);
   setTimeout(()=>{office.frame=f;console.error=log;r({noRods,thrown,after:calls-thrown>0,logged:errs.length,failures:office.failures})},800);
  }));
  assert.deepEqual(survives,{noRods:true,thrown:3,after:true,logged:1,failures:0});
  const failedBuild=await page.evaluate(()=>{
   const b=office.build;office.build=()=>{throw new Error('bad build')};office.builtPlan=null;
   let threw=false;try{office.draw()}catch{threw=true}
   const r={threw,loaded:office.loaded,again:office.draw()};
   office.build=b;office.loaded=true;office.loadError=null;office.builtPlan=null;office.frame(performance.now());
   return r;
  });
  assert.deepEqual(failedBuild,{threw:true,loaded:false,again:false},'a failed build is reported, never drawn half-built');
  check('3D rebuilt without a foosball table drops stale rods; a throwing frame logs once and the loop keeps drawing');
  const glide=await page.evaluate(()=>{
   office.activeUntil=0;office.camera.position.x+=0.5;office.frame(performance.now());
   return office.activeUntil>performance.now()+100&&!office.lively.call({walking:()=>false,playing:()=>false});
  });
  assert.equal(glide,true,'a moving 3D camera keeps 30fps; 3D ignores the cat');
  check('3D merges static furniture (<300 draw calls) while screens, LEDs, ball, rods and the sky-tinted window stay live; seats stay measurable and rebuilds free old batches');
  const bed3d=await page.evaluate(()=>{
   const spot=office.plan.pois.find(q=>q.bed);const p=[...office.people.values()][0];
   const saved={poi:p.poi,x:p.x,y:p.y,path:p.path,mode:p.mode,until:p.until,s:p.s};
   const inRoom=(o)=>{for(let x=o;x;x=x.parent)if(x===office.room)return true;return false};
   try{
    office.frame(performance.now());const emptyHidden=!!office.bedCover&&!office.bedCover.visible&&inRoom(office.bedCover);
    office.release(p);spot.taken=p.key;Object.assign(p,{poi:spot,x:spot.x,y:spot.y,path:[],mode:'wander',until:Infinity,s:{...p.s,status:'idle'}});
    office.frame(performance.now());const a=office.actors.get(p.key);
    const pose=()=>{a.obj.updateMatrixWorld(true);const v=[];a.obj.traverse(o=>{if(o.isBone)v.push(o.quaternion.toArray().join())});return v.join('|')};
    const p0=pose();
    for(let i=0;i<5;i++)office.syncActors(0.2);
    const still=a.still===true&&pose()===p0;
    return {emptyHidden,shown:office.bedCover.visible,flat:Math.abs(a.obj.rotation.x+Math.PI/2)<1e-6,alongBed:Math.abs(a.yaw-Math.PI/2)<1e-6,still};
   }finally{office.release(p);Object.assign(p,saved);office.frame(performance.now());}
  });
  assert.deepEqual(bed3d,{emptyHidden:true,shown:true,flat:true,alongBed:true,still:true});
  check('3D bed: the blanket cover shows only while someone lies there, flat, lengthwise and motionless');
  await openSettings(page);await page.selectOption('#langSel','zh-TW');await page.keyboard.press('Escape');
  assert.equal(await page.locator('#focusBtn').getAttribute('aria-label'),'只看辦公室');
  await openSettings(page);await page.selectOption('#langSel','auto');await page.keyboard.press('Escape');
  assert.equal(await page.locator('#focusBtn').getAttribute('aria-label'),'Office only');
  await page.click('#focusBtn');
  const focusState=()=>page.evaluate(()=>{
   const ex=document.getElementById('focusExit').getBoundingClientRect();
   return {focus:document.body.classList.contains('focus'),header:getComputedStyle(document.querySelector('header')).display,
    legend:getComputedStyle(document.getElementById('legend')).display,ver:getComputedStyle(document.getElementById('ver')).display,
    fill:Math.abs(document.getElementById('office').getBoundingClientRect().height-innerHeight)<=2,
    canvas:office.canvas.getBoundingClientRect().bottom<=innerHeight+1,scroll:document.documentElement.scrollHeight<=innerHeight,
    active:document.activeElement.id,label:document.getElementById('focusExit').getAttribute('aria-label'),
    onTop:document.elementFromPoint(ex.x+ex.width/2,ex.y+ex.height/2)?.id};
  });
  const inFocus={focus:true,header:'none',legend:'none',ver:'none',fill:true,canvas:true,scroll:true,active:'focusExit',label:'Show everything',onTop:'focusExit'};
  assert.deepEqual(await focusState(),inFocus);
  await screenshot(page,'office-only');
  await page.reload();await stable(page);
  assert.deepEqual(await focusState(),inFocus);
  await page.setViewportSize({width:320,height:200});await page.waitForTimeout(300);
  const tiny=await focusState();assert.equal(tiny.fill&&tiny.canvas&&tiny.scroll&&tiny.onTop==='focusExit',true,JSON.stringify(tiny));
  await screenshot(page,'office-only-tiny');
  // The 2D office labels switch to screen space when the room is scaled down.
  await page.evaluate(()=>{state.quality='mid';store.set('quality','mid');makeOffice()});
  await page.waitForFunction(()=>officeKind==='mid'&&office.framesShown>4);
  const tiny2d=await page.evaluate(()=>{office.frame(performance.now());return {zoom:office.cam.zoom<1,canvas:office.canvas.getBoundingClientRect().bottom<=innerHeight+1,scroll:document.documentElement.scrollHeight<=innerHeight}});
  assert.deepEqual(tiny2d,{zoom:true,canvas:true,scroll:true});
  await screenshot(page,'office-only-tiny-2d');
  await page.setViewportSize({width:1280,height:960});await page.waitForTimeout(200);
  check('office only fills the window down to 320x200, persists across reload, and its exit button sits above the canvas');
  await page.evaluate(()=>officeOpts.onHover(state.data.sessions[0],{x:200,y:200},true));
  assert.equal(await page.evaluate(()=>tipPinned),true);
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(()=>({tip:tipKey,focus:document.body.classList.contains('focus')})),{tip:null,focus:true});
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(()=>({focus:document.body.classList.contains('focus'),active:document.activeElement.id,header:getComputedStyle(document.querySelector('header')).display!=='none'})),{focus:false,active:'focusBtn',header:true});
  check('Escape closes a pinned tooltip first, then leaves office only and returns focus to its button');
  await page.click('#focusBtn');
  await page.evaluate(()=>onData({now:Date.now(),sessions:[]}));
  assert.deepEqual(await page.evaluate(()=>({wrap:document.getElementById('officeWrap').style.display,empty:!document.getElementById('officeEmpty').hidden,exit:document.getElementById('focusExit').getBoundingClientRect().width>0})),{wrap:'',empty:true,exit:true});
  await page.click('#focusExit');
  assert.equal(await page.evaluate(()=>document.getElementById('officeWrap').style.display),'none');
  // The toolbar is hidden in office only, so switch views the way a stored preference would.
  await page.click('#focusBtn');await page.evaluate(()=>{state.view='list';syncControls();render()});
  assert.equal(await page.evaluate(()=>document.body.classList.contains('focus')||!document.getElementById('focusBtn').hidden),false);
  await page.evaluate(()=>{state.view='office';state.focus=false;store.set('focus',false);store.set('view','office');syncControls()});
  await page.evaluate(s=>onData({now:Date.now(),sessions:s}),sessions);
  check('office only keeps an empty office and its exit button on screen, and does not apply to the list');
  await openSettings(page);
  await page.locator('#settingsMenu > summary').press('Escape');
  assert.equal(await page.locator('#settingsPanel').isVisible(),false);
  assert.equal(await page.locator('#settingsMenu > summary').evaluate(el=>el===document.activeElement),true);
  await openSettings(page);await page.click('h1');
  assert.equal(await page.locator('#settingsPanel').isVisible(),false);
  for (const width of [320,390,768,1280]) {
   await page.setViewportSize({width,height:800});
   for (const colorScheme of ['light','dark']) {
    await page.emulateMedia({colorScheme});
    await openSettings(page);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    const panel=await page.locator('#settingsPanel').boundingBox();
    assert.ok(panel.x>=0 && panel.x+panel.width<=width);
    await page.locator('#settingsMenu > summary').press('Escape');
    await screenshot(page,`toolbar-${width}-${colorScheme}`);
   }
  }
  check('settings close with Escape/outside click, restore focus, and fit narrow and wide screens in both themes');
  {
   const qp=await context.newPage();await qp.goto(base);await stable(qp);
   const q=await qp.evaluate(()=>{
    const plain={key:'qwen:q1',agent:'qwen',id:'q1',sessionId:'sid-1',cwd:'/p/q',status:'done',lastEventAt:Date.now(),model:'qwen4'};
    const job={...plain,key:'qwen:q2',id:'q2',subagent:true,jobId:'j_20261214_0123abcd'};
    const copies=(s)=>{const d=document.createElement('div');d.innerHTML=card(s,Date.now());return d.querySelectorAll('button.copy').length;};
    return {cmd:resumeCmd(plain),jobCmd:resumeCmd(job),plainCopy:copies(plain),jobCopy:copies(job),badge:OFFICE_AGENT_BADGES.qwen.image.complete&&OFFICE_AGENT_BADGES.qwen.image.naturalWidth>0};
   });
   assert.deepEqual(q,{cmd:"cd '/p/q' && qwen --resume 'sid-1'",jobCmd:'',plainCopy:1,jobCopy:0,badge:true});
   await qp.close();
   check('Qwen sessions resume with qwen --resume; delegate jobs get no resume button; the Qwen badge loads');
  }
  {
   // Muse took Qwen's place: it is in the legend and the filters, Qwen is in
   // neither, and a browser that had saved the Qwen filter shows everyone
   const mp=await context.newPage();await mp.goto(base);await stable(mp);
   const list=[['muse:m1','m1','muse'],['claude:c1','c1','claude'],['qwen:q1','q1','qwen']].map(([key,id,agent])=>({key,id,agent,project:agent,cwd:"/p/it's",status:'thinking',lastEventAt:Date.now(),turnStartedAt:Date.now()}));
   const m=await mp.evaluate(list=>{
    onData({now:Date.now(),sessions:list});
    const legend=[...document.querySelectorAll('#agentLegend span')].map(x=>x.textContent);
    const filters=[...document.querySelectorAll('#agentSeg button')].map(x=>x.dataset.v);
    const drawn=()=>[...office.people].filter(([,p])=>!p.leaving).map(([k])=>k).sort();
    const all=drawn();
    document.querySelector('#agentSeg button[data-v="muse"]').click();
    const only=drawn();
    return {legend,filters,all,only,cmd:resumeCmd(list[0]),name:AGENT_NAME.muse,badge:OFFICE_AGENT_BADGES.muse.image.complete&&OFFICE_AGENT_BADGES.muse.image.naturalWidth>0};
   },list);
   assert.deepEqual(m.legend,['Claude','Codex','Gemini','Muse']);
   assert.deepEqual(m.filters,['all','claude','codex','gemini','muse']);
   assert.deepEqual(m.all,['claude:c1','muse:m1','qwen:q1']);
   assert.deepEqual(m.only,['muse:m1']);
   assert.deepEqual([m.cmd,m.name,m.badge],["cd '/p/it'\\''s' && muse resume 'm1'",'Muse',true]);
   assert.equal(await mp.evaluate(()=>state.agent),'muse');
   await mp.evaluate(()=>store.set('agent','qwen'));
   await mp.reload();await stable(mp);
   assert.equal(await mp.evaluate(()=>state.agent),'all');
   await screenshot(mp,'muse');
   await mp.close();
   check('Muse has its badge, legend entry, filter and resume command; Qwen keeps its badge only, and a saved Qwen filter falls back to all');
  }
  assert.deepEqual(errors,[]);check('no uncaught browser errors');
  console.log('TOTAL',checks.length);
 } finally {
  await browser?.close();
  watcher.stop();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
 }
})().catch(e=>{console.error(e);process.exitCode=1});

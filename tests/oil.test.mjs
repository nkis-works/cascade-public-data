import test from 'node:test';import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {parseOilHtml,collectOil} from '../scripts/collect-oil.mjs';
import {EIA_INVENTORY_CSV,FRED_OIL_IDS,parseEiaInventoryCsv,parseFredOil} from '../scripts/oil-public-source.mjs';
import {OIL_SOURCES,OIL_FEED_URL,validateOil,oilSeriesHealth,oilChange,oilSpread,loadOil,oilPriceWindow} from '../src/oil-data.js';
const now=Date.parse('2026-10-14T16:00:00Z'),stamp=new Date(now).toISOString();
const html=Object.fromEntries(await Promise.all(Object.keys(OIL_SOURCES).map(async key=>[key,await readFile(new URL('fixtures/oil/'+key+'.html',import.meta.url),'utf8')])));
const fixture=()=>({schema:'PUBLIC_OIL_1',generated_at:stamp,series:Object.fromEntries(Object.entries(OIL_SOURCES).map(([key,s])=>[key,{state:'ready',checked_at:stamp,collected_at:stamp,source_url:s.url,unit:s.unit,...parseOilHtml(html[key],key)}]))});
test('EIA official table columns map dates and units without filling holidays',()=>{
 const bundle=validateOil(fixture(),{now});
 assert.deepEqual(bundle.series.wti.rows.at(-1),{date:'2026-10-06',value:96.24});
 assert.deepEqual(bundle.series.inventory.rows.at(-1),{date:'2026-10-02',value:424134});
 assert.equal(bundle.series.wti.release_date,'2026-10-07');assert.equal(bundle.series.wti.next_release_date,'2026-10-15');
 assert.ok(!bundle.series.wti.rows.some(r=>r.date==='2026-10-07'));
 assert.deepEqual(oilSpread(bundle),{date:'2026-10-06',value:125.44-96.24});
 assert.equal(oilChange(bundle.series.inventory).change,-3186);
});
test('parser rejects changed identity, columns, dates, missing releases and malformed numbers',()=>{
 for(const change of [s=>s.replace('Dollars per Barrel','unknown'),s=>s.replace('Cushing, OK','Other'),s=>s.replace('Release Date: 10/7/2026',''),s=>s.replace('96.24','96x24'),s=>s.replace('2026 Oct- 5','2026 Oct- 6'),s=>s.replace('Oct- 9','Oct- 8'),s=>s.replace("<td class='B3'>96.24</td>",'')])assert.throws(()=>parseOilHtml(change(html.wti),'wti'));
 assert.throws(()=>parseOilHtml(html.inventory.replace('10/02','11/02'),'inventory'));
 assert.throws(()=>parseOilHtml('<html>blocked</html>','wti'));
});
test('negative WTI and zero are valid price observations; use absolute changes, never log returns',()=>{
 const bundle=fixture(),s=bundle.series.wti;s.rows=s.rows.slice(-3);s.rows[0].value=-36.98;s.rows[1].value=0;s.rows[2].value=10;
 assert.equal(validateOil(bundle,{now}),bundle);assert.equal(oilChange(s).change,10);
 bundle.series.brent.rows=bundle.series.brent.rows.slice(0,-1);const spread=oilSpread(bundle);
 assert.ok(spread.date<bundle.series.wti.rows.at(-1).date,'spread must align actual observation dates');
});
test('schema rejects future, duplicate, reversed, invented source and incorrect inventory units',()=>{
 const mutations=[b=>b.series.wti.rows.at(-1).value=NaN,b=>b.series.wti.rows.at(-1).date='2026-10-31',b=>b.series.wti.rows.at(-1).date=b.series.wti.rows.at(-2).date,b=>b.series.wti.source_url='https://unknown.test',b=>b.series.inventory.unit='million_barrels',b=>b.series.inventory.rows.at(-1).value=-1,b=>b.series.wti.next_release_date='2030-10-15',b=>b.series.wti.release_date='2026-02-30',b=>b.generated_at='2099-01-01T00:00:00Z',b=>b.series.wti.checked_at='1900-01-01T00:00:00Z'];
 for(const mutate of mutations){const b=fixture();mutate(b);assert.throws(()=>validateOil(b,{now}));}
 const before=fixture(),after=fixture();after.series.wti.rows.pop();assert.throws(()=>validateOil(after,{now,previous:before}));
});
test('freshness uses EIA next release and grace period, while stopped collection is a separate warning',()=>{
 const s=fixture().series.inventory;
 assert.equal(oilSeriesHealth(s,{now}).warning,false,'holiday-delayed scheduled report remains valid');
 const stopped=oilSeriesHealth(s,{now:now+2*86400000});assert.equal(stopped.delayed,true);assert.equal(stopped.stale,false);
 assert.equal(oilSeriesHealth(s,{now:Date.parse('2026-10-19')}).stale,true);
 assert.equal(oilSeriesHealth({...s,state:'retained'},{now}).retained,true);
});
test('failed or invalid EIA series retains its original date and success timestamp; other series publish',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'oil-')),file=join(dir,'oil.json');
 const fetcher=async url=>new Response(html[Object.keys(OIL_SOURCES).find(k=>OIL_SOURCES[k].url===url)],{headers:{'content-type':'text/html'}});
 try{
  await collectOil({file,now,fetcher});const before=JSON.parse(await readFile(file));
  await collectOil({file,now:now+3600000,fetcher:async url=>url===OIL_SOURCES.wti.url?new Response('<html>changed</html>',{headers:{'content-type':'text/html'}}):fetcher(url)});
  const after=JSON.parse(await readFile(file));assert.equal(after.series.wti.state,'retained');assert.equal(after.series.wti.collected_at,before.series.wti.collected_at);assert.deepEqual(after.series.wti.rows,before.series.wti.rows);assert.equal(after.series.brent.state,'ready');assert.equal(after.series.brent.checked_at,new Date(now+3600000).toISOString());
 }finally{await rm(dir,{recursive:true,force:true});}
});

const FRED = 'https://fred.stlouisfed.org';
function publicPrices(id, series) {
 const latest=series.rows.at(-1),modified=series.release_date+'T12:00:00-05:00';
 const next=new Date(series.next_release_date).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
 const metadata={'@type':'Dataset',alternateName:id,distribution:{contentUrl:FRED+'/series/'+id},license:FRED+'/legal/#copyright-public-domain',dateModified:modified};
 return {
  csv:`observation_date,${id}\n${series.rows.map(({date,value})=>`${date},${value}`).join('\n')}\n`,
  page:`<script type="application/ld+json">${JSON.stringify(metadata)}</script>U.S. Energy Information Administration
    <span class="series-meta-value">${latest.date}:</span>
    <span class="series-meta-observation-value">${latest.value}</span>
    <span class="series-meta-value-units">Dollars per Barrel</span>
    Next Release Date: <span>${next}</span>`,
 };
}
function publicInventory(series) {
 const line=({date,value})=>`${series.release_date},${date},U.S.,WCESTUS1,${value}.0,`;
 const decoy=line(series.rows.at(-1)).replace('U.S.,WCESTUS1','PADD 1,WCESTP11');
 return `Release_Date,Date,Region,Sourcekey,Value,Suppression_Flag\r\n${series.rows.map(line).join('\r\n')}\r\n${decoy}\r\n`;
}
test('FRED validates the public EIA series and latest value, preserving missing and negative prices',()=>{
 const wti=fixture().series.wti,id=FRED_OIL_IDS.wti;
 wti.rows[0].value=-36.98;
 const {csv,page}=publicPrices(id,wti);
 assert.deepEqual(parseFredOil(csv+'2026-10-07,\n',page,id,now),{
  release_date:wti.release_date,next_release_date:wti.next_release_date,rows:wti.rows,
 });
 const lastLine=`${wti.rows.at(-1).date},${wti.rows.at(-1).value}\n`;
 for(const [badCsv,badPage] of [
  [csv.replace(id,FRED_OIL_IDS.brent),page],
  [csv+lastLine,page],
  [csv.replace(lastLine,`${wti.rows.at(-1).date},0\n`),page],
  [csv,page.replace('Dollars per Barrel','Unknown')],
  [csv,page.replace('copyright-public-domain','unknown-license')],
  [csv,page.replace(wti.release_date+'T','2099-01-01T')],
 ])assert.throws(()=>parseFredOil(badCsv,badPage,id,now));
});
test('weekly EIA CSV accepts only ordered U.S. commercial crude stocks with an explicit release date',()=>{
 const inventory=fixture().series.inventory,csv=publicInventory(inventory);
 assert.deepEqual(parseEiaInventoryCsv(csv),{
  release_date:inventory.release_date,next_release_date:'2026-10-14',next_release_estimated:true,rows:inventory.rows,
 });
 for(const bad of [
  csv.replace('Release_Date,Date','Date,Release_Date'),
  csv.replaceAll('WCESTUS1','OTHER'),
  csv.replace('U.S.,WCESTUS1','PADD 1,WCESTUS1'),
  csv.replace('424134.0,','4241.34,'),
  csv.replace('424134.0,','424134.0,Y'),
  csv+csv.split('\r\n')[1]+'\r\n',
 ])assert.throws(()=>parseEiaInventoryCsv(bad));
});
test('public oil sources recover all series despite EIA HTML 403 and preserve previous data on regression',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'oil-public-')),file=join(dir,'oil.json');
 const bundle=fixture(),urls=new Map(),calls=[];
 for(const [key,id] of Object.entries(FRED_OIL_IDS)){
  const {csv,page}=publicPrices(id,bundle.series[key]);
  urls.set(`${FRED}/graph/fredgraph.csv?id=${id}`,[csv,'application/csv']);
  urls.set(`${FRED}/series/${id}`,[page,'text/html']);
 }
 urls.set(EIA_INVENTORY_CSV,[publicInventory(bundle.series.inventory),'text/plain']);
 const fetcher=async url=>{
  calls.push(url);
  if(!urls.has(url))return new Response('blocked',{status:403});
  const [body,type]=urls.get(url);
  return new Response(body,{headers:{'content-type':type}});
 };
 try{
  await collectOil({file,now,fetcher});
  const before=JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(new Set(calls),new Set([...urls.keys(),OIL_SOURCES.inventory.url]));
  assert.equal(calls.length,urls.size+1);
  for(const [key,expected] of Object.entries(bundle.series)){
   const actual=before.series[key];
   assert.equal(actual.state,'ready');
   assert.equal(actual.source_url,expected.source_url);
   assert.equal(actual.release_date,expected.release_date);
   assert.deepEqual(actual.rows,expected.rows);
  }
  assert.equal(before.series.inventory.next_release_estimated,true);
  assert.equal(before.series.wti.next_release_date,bundle.series.wti.next_release_date);
  assert.equal(before.series.wti.next_release_estimated,undefined);

  const id=FRED_OIL_IDS.wti,stale=structuredClone(bundle.series.wti);
  stale.rows.pop();
  const {csv,page}=publicPrices(id,stale);
  urls.set(`${FRED}/graph/fredgraph.csv?id=${id}`,[csv,'application/csv']);
  urls.set(`${FRED}/series/${id}`,[page,'text/html']);
  urls.set(EIA_INVENTORY_CSV,[publicInventory({...bundle.series.inventory,release_date:'2026-10-08'}),'text/plain']);
  await collectOil({file,now:now+3600000,fetcher});
  const after=JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(after.series.wti,{...before.series.wti,state:'retained',checked_at:new Date(now+3600000).toISOString()});
  assert.equal(after.series.brent.state,'ready');
  assert.equal(after.series.inventory.state,'ready');
  assert.equal(after.series.inventory.release_date,before.series.inventory.release_date);
  assert.equal(after.series.inventory.next_release_date,before.series.inventory.next_release_date);

  const current=publicPrices(id,bundle.series.wti);
  urls.set(`${FRED}/graph/fredgraph.csv?id=${id}`,[current.csv,'application/csv']);
  urls.set(`${FRED}/series/${id}`,[current.page,'text/html']);
  urls.set(OIL_SOURCES.wti.url,[html.wti.replace("96.24</td>\n <td class='B3'></td>","96.24</td>\n <td class='B3'>97.25</td>")
   .replace('Release Date: 10/7/2026','Release Date: 10/14/2026').replace('Next Release Date: 10/15/2026','Next Release Date: 10/21/2026'),'text/html']);
  urls.set(OIL_SOURCES.inventory.url,[html.inventory,'text/html']);
  await collectOil({file,now:Date.parse('2026-10-19T16:00:00Z'),fetcher});
  const recovered=JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(recovered.series.wti.rows.at(-1),{date:'2026-10-07',value:97.25});
  assert.equal(recovered.series.wti.next_release_date,'2026-10-21');
  assert.equal(recovered.series.inventory.next_release_date,bundle.series.inventory.next_release_date);
  assert.equal(recovered.series.inventory.next_release_estimated,false);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('browser fetch allows only fixed public snapshots, rejects malformed/oversized data, and marks fallback',async()=>{
 const data=fixture(),calls=[];const response=()=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
 const fresh=await loadOil(async url=>{calls.push(url);return response();},{now});assert.equal(fresh.mode,'automatic');assert.deepEqual(calls,[OIL_FEED_URL]);
 calls.length=0;const old=await loadOil(async url=>{calls.push(url);return url===OIL_FEED_URL?new Response('bad',{status:503}):response();},{now});assert.equal(old.mode,'fallback');assert.deepEqual(calls,[OIL_FEED_URL,'/data/oil.json']);
 await assert.rejects(()=>loadOil(async()=>new Response('x'.repeat(160000),{headers:{'content-type':'application/json'}})));
 await assert.rejects(()=>loadOil(async()=>new Response('{}',{headers:{'content-type':'application/json'}})));
});
// Synthetic boundary-test rows only; the published snapshot is checked separately below.
const expandedFixture=()=>{
 const bundle=fixture();
 for(const [key,series]of Object.entries(bundle.series)){
  const latest=series.rows.at(-1),count=key==='inventory'?260:780,step=(key==='inventory'?7:1)*86400000;
  series.rows=Array.from({length:count},(_,i)=>({date:new Date(Date.parse(latest.date)-(count-1-i)*step).toISOString().slice(0,10),value:latest.value}));
 }
 return bundle;
};
test('price histories retain 780 observations while inventories retain 260, and reject overflow',()=>{
 const bundle=expandedFixture();validateOil(bundle,{now});
 assert.equal(bundle.series.wti.rows.length,780);assert.equal(bundle.series.brent.rows.length,780);assert.equal(bundle.series.inventory.rows.length,260);
 for(const key of Object.keys(OIL_SOURCES)){
  const overflow=expandedFixture(),rows=overflow.series[key].rows;
  rows.unshift({date:new Date(Date.parse(rows[0].date)-86400000).toISOString().slice(0,10),value:rows[0].value});
  assert.throws(()=>validateOil(overflow,{now}),key+' history overflow');
 }
});
test('expanded fixture fits the unchanged 150000-byte browser limit',async()=>{
 const data=expandedFixture(),body=JSON.stringify(data);assert.ok(Buffer.byteLength(body)<150000);
 const loaded=await loadOil(async()=>new Response(body,{headers:{'content-type':'application/json'}}),{now});
 assert.equal(loaded.bundle.series.wti.rows.length,780);assert.equal(loaded.bundle.series.brent.rows.length,780);assert.equal(loaded.bundle.series.inventory.rows.length,260);
});
test('price windows use calendar months and clamp month ends, independent of observation count',()=>{const rows=['2026-04-29','2026-04-30','2026-05-01','2026-07-31'].map(date=>({date,value:1}));assert.deepEqual(oilPriceWindow(rows,3).map(r=>r.date),['2026-04-30','2026-05-01','2026-07-31']);assert.equal(oilPriceWindow(rows,12).length,4);assert.deepEqual(oilPriceWindow([],3),[]);assert.deepEqual(oilPriceWindow(rows,6),[]);});

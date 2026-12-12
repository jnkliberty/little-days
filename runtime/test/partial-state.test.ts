import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('growth history retains a failed measurement until a denial and replaces unaffected data',async()=>{
  const source=readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  const S:any={auth:'ready',child:{id:7},tab:'charts',growthRequest:0,growthEntries:[{id:'height:1',cm:51},{id:'weight:1',kg:4}]};
  const data={childId:7,entries:[{id:'weight:2',kg:5}],unavailable:['height'],failedResources:['height']};
  const context:any={S,growthPending:0,homeGrowthAt:0,homeGrowthDay:'',HOME_RECHECK:100000,
    meKey:()=>1,todayISO:()=>'2026-12-11',render:()=>{},resourceAllowed:()=>true,LittleDaysAPI:{growth:async()=>data}};
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function loadGrowthHistory('),source.indexOf('async function submitChild(')),context);
  await context.loadGrowthHistory();
  assert.equal(S.growthEntries.length,2);
  assert.equal(S.growthEntries.find((e:any)=>e.kg)?.kg,5);
  assert.equal(S.growthEntries.find((e:any)=>e.cm)?.cm,51);
  assert.equal(S.growthLoaded,false);
  data.failedResources=[];
  await context.loadGrowthHistory();
  assert.equal(S.growthEntries.length,1);
  assert.equal(S.growthLoaded,true);
  assert.deepEqual(S.growthUnavailable,['height']);
  let signedOut=false;
  context.signInAgain=()=>{signedOut=true;};
  context.LittleDaysAPI.growth=async()=>{throw Object.assign(new Error('Sign in again'),{status:401});};
  await context.loadGrowthHistory();
  assert.equal(signedOut,true);
  assert.equal(S.growthEntries.length,0);
});

test('partial measurements remain labeled after login and clear with fresh data without masking a write error',()=>{
  const source=readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  const S={message:'',unavailableResources:['height'],writeError:''};
  const context:any={S,t:(key:string)=>key,esc:String,ic:()=>'',W:{chooseLoggedBy:['Choose an adult.']}};
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function messageHTML('),source.indexOf('let chartDrag = null')),context);
  assert.match(context.messageHTML(),/recordsUnavailable/);
  S.message=S.writeError='save failure';
  assert.match(context.messageHTML(),/save failure/);
  S.message=''; S.unavailableResources=[];
  assert.equal(context.messageHTML(),'');
});

test('a failed measurement refresh keeps cached measurements without completing its day',()=>{
  const source=readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  const begin=source.indexOf('function applyEntries('),end=source.indexOf('function applySharedFields(',begin);
  const date=(day:number)=>`2026-10-${String(25+day).padStart(2,'0')}`;
  const S={entries:[{id:'height:1',type:'growth',t:600,cm:50},{id:'sleep:1',type:'sleep',t:700,dur:10}]};
  const context:any={S,Set,Map,JSON,String,replyOrder:{days:new Map()},homeReads:new Set(),
    shiftISO:(_d:string,day:number)=>date(day),isoDay:(d:string)=>Number(d.slice(-2))-25,
    dayOf:(t:number)=>Math.floor(t/1440),setEntries:(entries:any)=>{S.entries=entries;},hideDeleted:(entries:any)=>entries,growthChanged:()=>{}};
  vm.createContext(context);vm.runInContext(source.slice(begin,end),context);
  const state={today:date(0),entries:[{id:'sleep:1',type:'sleep',t:700,dur:20}],unavailableResources:['height']};
  context.applyEntries(state,1,date(0),date(0),0);
  assert.equal(S.entries.find(e=>e.id==='height:1')?.cm,50);
  assert.equal(S.entries.find(e=>e.id==='sleep:1')?.dur,20);
  assert.equal(context.homeReads.size,0);
  context.applyEntries({...state,unavailableResources:[],resourceStatus:{height:'denied'}},2,date(0),date(0),0);
  assert.ok(!S.entries.some(e=>e.id==='height:1'));
  context.applyEntries({...state,unavailableResources:[]},3,date(0),date(0),0);
  assert.ok(!S.entries.some(e=>e.id==='height:1'));
  assert.equal(context.homeReads.size,2);
});

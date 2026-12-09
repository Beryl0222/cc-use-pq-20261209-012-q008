import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {Workbench} from "../src/ride/ledger.js";
import {TableReader} from "../src/stream/table.js";
import {Bundles} from "../src/stream/bundle.js";
import {Timetable} from "../src/network/timetable.js";
import {intake} from "../src/office/intake.js";
import {clocks} from "../src/office/clocks.js";
import {claims,disputes,sealDisputes} from "../src/office/disputes.js";
import {transfers} from "../src/office/service.js";
import {stranded} from "../src/office/accessibility.js";
import {publish} from "../src/office/certificates.js";
import {verdict,windowOf,narrow,noEarlierThan} from "../src/ride/clock.js";
import {board,cancel,issue,pack,skewed,folder,put,filter} from "./fixture.js";

function receive(input:Buffer,target:Workbench){
  const reader=new TableReader();
  const batches=new Bundles(part=>target.submit(part));
  reader.push(input,row=>batches.row(row));
  reader.finish();
  batches.finish(reader.offset);
  return target;
}

// 换乘路线 Alpha：Shuttle(Gate10→Hill21) 步行5分+Dock最少1分 → River(Dock27→Ice34)。
const issued=()=>pack("Desk1","Desk",1,[issue("Alpha",1,0,1,55)]);
const north=()=>pack("North1","NorthCar",1,[board("Alpha","Shuttle","Gate",10)]);
const river=(at:number)=>pack("River1","RiverCar",1,[board("Alpha","River","Dock",at)]);
const review=()=>claims({label:"接驳复核",claims:[
  {number:"One",ticket:"Alpha",trip:"River",message:"换乘是否赶上"}
]});

test("换算保留真实时刻区间而不是伪装成单个点时刻",()=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const basis={source:"RiverCar",allowed:{early:2,late:2},verified:null,point:null};
  assert.deepEqual(windowOf(27,basis),{earliest:25,latest:29});
  assert.equal(verdict(windowOf(25,basis),27),"inside");
  assert.equal(verdict(windowOf(27,basis),27),"straddle");
  assert.equal(verdict(windowOf(30,basis),27),"outside");
  // 下界（走完进站通道的最早时点）三态同样成立。
  assert.equal(noEarlierThan({earliest:29,latest:31},29),"inside");
  assert.equal(noEarlierThan({earliest:27,latest:28},29),"outside");
  assert.equal(noEarlierThan({earliest:28,latest:30},29),"straddle");
});

test("读数跨发车门槛时后段保留为争议且继续占用预留席位",()=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const desk=receive(Buffer.concat([issued(),north(),river(27)]),new Workbench(schedule));
  const ticket=desk.tickets.get("Alpha");
  assert.deepEqual(ticket.itinerary.map(c=>c.state),["boarded","disputed"]);
  assert.equal(ticket.status,"disputed");
  const coupon=ticket.itinerary[1];
  assert.deepEqual(coupon.window,{earliest:25,latest:29});
  assert.equal(coupon.clock?.source,"RiverCar");
  assert.ok(coupon.evidence);
  // 争议票段不释放，原承诺仍有可兑现资源。
  assert.equal(desk.tickets.loads.report(schedule.trip("River"))[0].reserved.places,1);
  // 值班台同时看到已乘票段与争议后段。
  const result=disputes({desk,length:0,parsed:0,peak:0,sha256:"",fault:null},review());
  assert.deepEqual(result.open,["One"]);
  assert.equal(result.decision[0].ambiguous,true);
  assert.equal(result.decision[0].capacityHeld,true);
  assert.deepEqual(result.decision[0].window,{earliest:25,latest:29});
  assert.throws(()=>sealDisputes({desk,length:0,parsed:0,peak:0,sha256:"",fault:null},review()),
    {code:"dispute_pending"});
});

test("整段在内可确定赶上、整段越线可确定未赶上",()=>{
  // 首段 Shuttle 发车 10、出票于 1：NorthCar 容差 ±1，读数 9 的真实区间[8,10]，
  // 上界不晚于发车 10、下界不早于出票 1，两道门槛整体在内，确定核销上车。
  const onTimeSchedule=skewed({NorthCar:{early:1,late:1}});
  const onTime=receive(Buffer.concat([issued(),
    pack("North1","NorthCar",1,[board("Alpha","Shuttle","Gate",9)])]),new Workbench(onTimeSchedule));
  assert.equal(onTime.tickets.get("Alpha").itinerary[0].state,"boarded");
  assert.deepEqual(onTime.tickets.get("Alpha").itinerary[0].window,{earliest:8,latest:10});
  // 换乘门槛 = 上段到达 Hill 20 + 步行5 + Dock最少1 = 26。
  // 容差 ±1：换乘段读数 24 的真实区间[23,25]，上界 25 仍早于门槛 26，
  // 在读数处理阶段即确定不满足换乘，沿用原 transfer_time 拒绝，不写入状态。
  const schedule=skewed({RiverCar:{early:1,late:1}});
  const late=new Workbench(schedule);
  receive(Buffer.concat([issued(),north()]),late);
  assert.throws(()=>receive(river(24),late),{code:"transfer_time"});
  assert.equal(late.tickets.get("Alpha").itinerary[1].state,"reserved");
});

test("晚一轮送达的校时材料收窄偏差后可关闭争议",()=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const desk=new Workbench(schedule);
  receive(Buffer.concat([issued(),north(),river(27)]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"disputed");
  // 时钟实际快 1 分：真实 26，确定赶上。
  receive(pack("Clock1","RiverCar",2,[["clock","RiverCar",1,0]]),desk);
  const ticket=desk.tickets.get("Alpha");
  assert.deepEqual(ticket.itinerary.map(c=>c.state),["boarded","boarded"]);
  assert.equal(ticket.status,"complete");
  assert.deepEqual(ticket.itinerary[1].window,{earliest:26,latest:27});
  assert.equal(desk.tickets.loads.report(schedule.trip("River"))[0].reserved.places,0);
  const reviewNow=disputes({desk,length:0,parsed:0,peak:0,sha256:"",fault:null},review());
  assert.equal(reviewNow.open.length,0);
  assert.equal(reviewNow.decision[0].status,"boarded");
});

test("校时确认真实越线时争议收口为错过并释放席位",()=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const desk=new Workbench(schedule);
  // 读数 28，原始区间[26,30] 跨越 27，先保留争议。
  receive(Buffer.concat([issued(),north(),river(28)]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"disputed");
  const swipePoint=desk.tickets.get("Alpha").itinerary[1].evidence;
  // 时钟实际慢 2 分：真实区间[28,30]，整体晚于 27 发车。
  receive(pack("Clock1","RiverCar",2,[["clock","RiverCar",0,2]]),desk);
  const states=desk.tickets.get("Alpha").itinerary.map(c=>c.state);
  assert.deepEqual(states,["boarded","missed"]);
  assert.equal(desk.tickets.get("Alpha").status,"missed");
  assert.equal(desk.tickets.loads.report(schedule.trip("River"))[0].reserved.places,0);
  // 晚到判断仍可查到原始车载刷票点位，校时依据单独保留在 clock 中。
  const missed=desk.tickets.get("Alpha").itinerary[1];
  assert.equal(missed.evidence,swipePoint);
  assert.deepEqual(missed.window,{earliest:28,latest:30});
  assert.equal(missed.clock?.verified?.late,2);
});

test("另一有权车载来源的独立证据可关闭争议",()=>{
  // 新增一个也有权核销 River 的零容差来源。
  const raw={...skewed({RiverCar:{early:2,late:2}}).catalogue()};
  raw.sources=[...raw.sources,
    {id:"RiverCar2",dispatch:false,boarding:["Tight","River"],clock:{early:0,late:0}}];
  const schedule=new Timetable(raw);
  const desk=new Workbench(schedule);
  receive(Buffer.concat([issued(),north(),river(27)]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"disputed");
  // 零容差来源的独立读数 27，确定赶上。
  receive(pack("River2","RiverCar2",1,[board("Alpha","River","Dock",27)]),desk);
  assert.deepEqual(desk.tickets.get("Alpha").itinerary.map(c=>c.state),["boarded","boarded"]);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].clock?.source,"RiverCar2");
});

test("校时只能收窄、同输入幂等，禁止放宽反复改变办结",()=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const desk=new Workbench(schedule);
  receive(Buffer.concat([issued(),north(),river(27)]),desk);
  receive(pack("Clock1","RiverCar",2,[["clock","RiverCar",1,1]]),desk);
  const before=desk.tickets.get("Alpha");
  assert.equal(before.itinerary[1].state,"disputed");
  // 重发同一份校时材料：结论不变。
  receive(pack("Clock1","RiverCar",2,[["clock","RiverCar",1,1]]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"disputed");
  // 放宽已验证偏差被拒绝（事务失败，不消耗序号）。
  assert.throws(()=>receive(pack("Clock2","RiverCar",3,[["clock","RiverCar",2,2]]),desk),
    {code:"clock_widened"});
  // 超出登记允许范围被拒绝（序号 3 仍未被占用）。
  assert.throws(()=>receive(pack("Clock3","RiverCar",3,[["clock","RiverCar",3,0]]),desk),
    {code:"clock_outside"});
  // 纯函数规则：收窄/相同/放宽的判定稳定。
  const allowed={early:2,late:2};
  assert.equal(narrow(null,{early:1,late:1},allowed),"narrowed");
  assert.equal(narrow({early:1,late:1},{early:1,late:1},allowed),"same");
  assert.equal(narrow({early:1,late:1},{early:2,late:1},allowed),"widened");
  assert.equal(narrow({early:1,late:1},{early:1,late:3},allowed),"outside_tolerance");
});

test("存在仍可能赶上的偏差时到点不判错过，超出所有偏差后才错过",()=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const desk=new Workbench(schedule);
  receive(Buffer.concat([issued(),north()]),desk);
  // 用带时刻的后续出票推进事件时钟到 28：发车 27 + 最大快偏 2 = 29，仍可能赶上，票段保留。
  receive(pack("Desk2","Desk",2,[issue("Beta",1,0,28,80,"Gate","Ice")]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"reserved");
  // 推进到 30：任何偏差下都晚于发车，确定错过并释放。
  receive(pack("Desk3","Desk",3,[issue("Gamma",1,0,30,80,"Gate","Ice")]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"missed");
});

test("换乘步行门槛跨线同样保留为争议",()=>{
  const schedule=skewed({RiverCar:{early:1,late:1}});
  const desk=new Workbench(schedule);
  receive(Buffer.concat([issued(),north()]),desk);
  // 换乘最早可行时刻 = 21 + 5 + 1 = 27；读数 27，区间[26,28] 跨 27。
  receive(river(27),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"disputed");
  assert.equal(transfers({desk,length:0,parsed:0,peak:0,sha256:"",fault:null} as never).disputed[0].ticket,"Alpha");
});

test("首段调度与车载时钟偏差也按区间认定",()=>{
  const schedule=skewed({NorthCar:{early:1,late:1}});
  const desk=new Workbench(schedule);
  receive(issued(),desk);
  // Shuttle  Gate 发车 10；读数 10，区间[9,11] 跨 10。
  receive(pack("North1","NorthCar",1,[board("Alpha","Shuttle","Gate",10)]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[0].state,"disputed");
  assert.equal(desk.tickets.get("Alpha").status,"disputed");
  // 校时确认时钟快 1：真实 9，确定赶上。
  receive(pack("ClockN","NorthCar",2,[["clock","NorthCar",1,0]]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[0].state,"boarded");
});

test("同一输入在任意字节切分下区间与办理结果一致",()=>folder(async dir=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const tape=Buffer.concat([
    issued(),north(),river(27),
    pack("Clock1","RiverCar",2,[["clock","RiverCar",1,0]])
  ]);
  const path=await put(dir,"skew",tape);
  const whole=await intake(path,schedule,8192);
  for(const chunk of [1,2,3,5,7,13,64,8192]){
    const part=await intake(path,schedule,chunk);
    const t=part.desk.tickets.get("Alpha");
    assert.deepEqual(t.itinerary.map(c=>[c.state,c.window]),
      whole.desk.tickets.get("Alpha").itinerary.map(c=>[c.state,c.window]));
    assert.equal(t.status,whole.desk.tickets.get("Alpha").status);
  }
  const ticket=whole.desk.tickets.get("Alpha");
  assert.deepEqual(ticket.itinerary.map(c=>c.state),["boarded","boarded"]);
  assert.deepEqual(ticket.itinerary[1].window,{earliest:26,latest:27});
}));

test("值班台时钟依据与滞留清单可查且材料晚到仍保持确定性",()=>folder(async dir=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const tape=Buffer.concat([issued(),north(),river(27)]);
  const path=await put(dir,"hold",tape);
  const read=await intake(path,schedule,4);
  const view=clocks(read);
  const row=view.rows.find(r=>r.source==="RiverCar")!;
  assert.deepEqual(row.allowed,{early:2,late:2});
  assert.equal(row.status,"tolerance_only");
  assert.deepEqual(row.effective,{early:2,late:2});
  const stuck=stranded(read,28)[0];
  assert.equal(stuck.ticket,"Alpha");
  assert.equal(stuck.disputed,true);
  assert.deepEqual(stuck.window,{earliest:25,latest:29});
  // 重放同一文件（含同包重传语义）不改变结论。
  const again=await intake(await put(dir,"hold2",tape),schedule,11);
  assert.equal(again.desk.tickets.get("Alpha").status,"disputed");
  await readFile(path);
}));

test("争议中撤销保留已乘票段并释放争议席位，未结争议阻止核账",()=>folder(async dir=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const desk=new Workbench(schedule);
  receive(Buffer.concat([issued(),north(),river(27)]),desk);
  assert.equal(desk.tickets.get("Alpha").itinerary[1].state,"disputed");
  // 撤销争议车票：已乘首段保留，争议后段释放。
  receive(pack("DeskCancel","Desk",2,[cancel("Alpha",28)]),desk);
  const ticket=desk.tickets.get("Alpha");
  assert.deepEqual(ticket.itinerary.map(c=>c.state),["boarded","released"]);
  assert.equal(ticket.status,"cancelled");
  assert.equal(desk.tickets.loads.report(schedule.trip("River"))[0].reserved.places,0);
  assert.equal(desk.tickets.loads.report(schedule.trip("Shuttle"))[0].used.places,1);
}));

test("有未结争议的资料不能签发核账凭单，收口后方可",()=>folder(async dir=>{
  const schedule=skewed({RiverCar:{early:2,late:2}});
  const tape=Buffer.concat([issued(),north(),river(27)]);
  const held=await intake(await put(dir,"held",tape),schedule,5);
  assert.throws(()=>publish(held,filter),{code:"unsettled"});
  const closed=Buffer.concat([tape,pack("Clock1","RiverCar",2,[["clock","RiverCar",1,0]])]);
  const done=await intake(await put(dir,"done",closed),schedule,7);
  const receipt=publish(done,filter);
  assert.equal(receipt.counts.complete,1);
  assert.equal(receipt.tickets[0].legs[1].window!.earliest,26);
}));

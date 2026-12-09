import {check,digest} from "../stream/table.js";
import {code,list,name,order,shape,unique} from "../stream/values.js";
import {type Intake} from "./intake.js";
import {type ClockBasis} from "../ride/clock.js";
import {type TimeWindow} from "../ride/tickets.js";

function claim(value:unknown){
  const row=shape(value,["number","ticket","trip","message"]);
  return {number:code(row.number),ticket:code(row.ticket),trip:code(row.trip),message:name(row.message)};
}

export function claims(raw:unknown){
  const value=shape(raw,["label","claims"]);
  const items=list(value.claims,1000).map(claim);
  check(items.length,"claims_empty",0,"没有要核对的上下车异议");
  unique(items,row=>row.number,"claim_id");
  return {label:name(value.label),claims:items.sort((a,b)=>order(a.number,b.number))};
}

// 有范围的时刻依据：保留换算后的真实时刻区间，不打印成单个点。
function basis(clock:ClockBasis|null){
  if(!clock) return null;
  return {
    source:clock.source,
    allowed:clock.allowed,
    verified:clock.verified,
    calibration:clock.point,
    effective:clock.verified??clock.allowed
  };
}

export function disputes(data:Intake,request:ReturnType<typeof claims>){
  const decision=request.claims.map(item=>{
    data.desk.schedule.trip(item.trip);
    const ticket=data.desk.tickets.byId.get(item.ticket);
    if(!ticket) return {claim:item,status:"unknown_ticket",point:null,issued:null,stop:null,
      window:null,clock:null,reading:null};
    const ride=ticket.itinerary.find(row=>row.segment.trip===item.trip);
    if(!ride) return {claim:item,status:"unassigned_trip",point:null,issued:ticket.issue,stop:null,
      window:null,clock:null,reading:null};
    const window:TimeWindow|null=ride.window;
    return {claim:item,status:ride.state,point:ride.evidence,issued:ticket.issue,stop:ride.from,
      reading:ride.usedAt,window,clock:basis(ride.clock),
      departure:ride.depart,
      // 区间是否同时含赶上与未赶上两种可能；争议时值班台据此看到后段仍未了结。
      ambiguous:ride.state==="disputed",
      // 后续出票须知道原承诺是否仍有可兑现资源：争议票段继续占用预留席位。
      capacityHeld:ride.state==="reserved"||ride.state==="disputed"};
  });
  const open=decision.filter(r=>r.status==="reserved"||r.status==="disputed").map(r=>r.claim.number);
  return {label:request.label,decision,open,fault:data.fault};
}

export function sealDisputes(data:Intake,request:ReturnType<typeof claims>){
  const review=disputes(data,request);
  check(!review.fault&&!review.open.length,"dispute_pending",0,"资料不完整或仍有异议待确认");
  const body={version:1,input:data.sha256,schedule:data.desk.schedule.hash,review};
  return {...body,signature:digest(JSON.stringify(body))};
}

export function verifyDisputes(data:Intake,request:ReturnType<typeof claims>,raw:unknown){
  const value=shape(raw,["version","input","schedule","review","signature"]);
  const actual=sealDisputes(data,request);
  check(value.input===actual.input&&value.schedule===actual.schedule,"dispute_source",0,"异议核定采用不同资料");
  check(JSON.stringify(value)===JSON.stringify(actual),"dispute_integrity",0,"异议核定结果无法复算");
  return {verified:true,claims:actual.review.decision.length,signature:actual.signature};
}

import {type Point,check} from "../stream/table.js";
import {type Issue,type Swipe,type Cancel,type ClockCheck} from "../stream/bundle.js";
import {type Timetable,type Source} from "../network/timetable.js";
import {type Plan,type Ride,paths} from "../network/paths.js";
import {Loads,type Load} from "./capacity.js";
import {type ClockBasis,effective,narrow,noEarlierThan,verdict,windowOf} from "./clock.js";

export type RideState="reserved"|"boarded"|"missed"|"released"|"disputed";
export type TimeWindow={earliest:number;latest:number};
export type Coupon=Ride&{
  state:RideState;
  usedAt:number|null;
  evidence:Point|null;
  origin:string|null;
  window:TimeWindow|null;
  clock:ClockBasis|null;
  swipe:Swipe|null;
};
export type Ticket={
  id:string;party:string;origin:string;destination:string;issued:number;deadline:number;
  load:Load;itinerary:Coupon[];price:number;issue:Point;change:Point|null;
  dispatch:string;
  status:"open"|"complete"|"missed"|"cancelled"|"disputed";
};

export function progress(ticket:Ticket){
  return ticket.itinerary.findIndex(item=>item.state==="reserved"||item.state==="disputed");
}

export class Tickets {
  readonly byId=new Map<string,Ticket>();
  readonly loads:Loads;
  readonly clocks=new Map<string,ClockBasis>();
  private clock=0;

  constructor(readonly schedule:Timetable,old?:Tickets) {
    this.loads=old?.loads.clone()??new Loads(id=>schedule.trip(id));
    if(old){
      for(const [id,ticket] of old.byId) this.byId.set(id,ticket);
      for(const [id,basis] of old.clocks) this.clocks.set(id,{...basis,allowed:{...basis.allowed},
        verified:basis.verified?{...basis.verified}:null});
      this.clock=old.clock;
    }
  }

  private addPlan(event:Issue,plan:Plan){
    const load={places:event.size,chairs:event.chairs};
    for(const ride of plan.rides) this.loads.apply({segment:ride.segment,use:load},"reserve");
    return {id:event.ticket,party:event.party,origin:event.from,destination:event.to,issued:event.request,
      deadline:event.deadline,load,price:plan.fare,issue:event.point,change:null,dispatch:event.source,status:"open",
      itinerary:plan.rides.map(ride=>({...ride,state:"reserved",usedAt:null,evidence:null,
        origin:null,window:null,clock:null,swipe:null}))} satisfies Ticket;
  }

  issue(event:Issue,origin:Source){
    const at=event.point.from;
    check(origin.dispatch,"dispatch",at,"出票必须由调度来源登记");
    check(!this.byId.has(event.ticket),"ticket_exists",at,"该票号已登记");
    check(this.byId.size<20_000,"ticket_limit",at,"同一来件的票号过多");
    this.advance(event.request,event.point);
    const candidates=paths(this.schedule,this.loads,{from:event.from,to:event.to,after:event.request,
      by:event.deadline,load:{places:event.size,chairs:event.chairs}});
    check(candidates.length,"no_route",at,"没有符合时间和席位要求的接驳路线");
    this.byId.set(event.ticket,this.addPlan(event,candidates[0]));
  }

  get(id:string,at=0){
    const value=this.byId.get(id);
    check(value,"ticket_unknown",at,"找不到对应票号");
    return value;
  }

  // 取某来源当前的时钟偏差认定；尚未有任何校时材料时按登记允许范围建立。
  private basis(source:string):ClockBasis{
    const known=this.clocks.get(source);
    if(known) return known;
    const registered=this.schedule.origin(source);
    const fresh:ClockBasis={source,allowed:{...registered.clock},verified:null,point:null};
    this.clocks.set(source,fresh);
    return fresh;
  }

  private drop(ticket:Ticket,first:number,state:"missed"|"cancelled",at:number,point:Point){
    const list=[...ticket.itinerary];
    for(let i=first;i<list.length;i++){
      const ride=list[i];
      if(ride.state!=="reserved"&&ride.state!=="disputed") continue;
      this.loads.apply({segment:ride.segment,use:ticket.load},"release");
      list[i]={...ride,state:state==="missed"&&i===first?"missed":"released",usedAt:at,evidence:point};
    }
    this.byId.set(ticket.id,{...ticket,itinerary:list,status:state,change:point});
  }

  // 到点判定：只有在任何有权车载来源的时钟偏差下，未来读数都不可能赶上时，才确定错过并释放。
  // 只要存在一种仍可能赶上的偏差，票段保留为预留（争议资源不提前释放）。
  private advance(now:number,point:Point){
    check(now>=this.clock,"event_time",point.from,"接驳事件时刻倒退");
    this.clock=now;
    for(const ticket of this.byId.values()){
      if(ticket.status!=="open"&&ticket.status!=="disputed") continue;
      const first=progress(ticket);
      if(first<0) continue;
      const coupon=ticket.itinerary[first];
      const slack=Math.max(0,...this.schedule.boardingSources(coupon.segment.trip)
        .map(s=>effective(this.basis(s.id)).early));
      if(coupon.depart+slack<now) this.drop(ticket,first,"missed",now,point);
    }
  }

  cancel(event:Cancel,origin:Source){
    check(origin.dispatch,"dispatch",event.point.from,"调度来源才可撤销车票");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,event.point.from);
    check(ticket.status==="open"||ticket.status==="disputed","ticket_closed",event.point.from,"车票已经结束办理");
    this.drop(ticket,progress(ticket),"cancelled",event.at,event.point);
  }

  // 对一次车载读数做有范围的时刻认定，返回两类门槛的三态结论及依据。
  private assess(ticket:Ticket,coupon:Coupon,index:number,event:Swipe,origin:Source){
    const clock=this.basis(origin.id);
    const win=windowOf(event.at,clock);
    const departure=verdict(win,coupon.depart);
    let lower:{threshold:number;verdict:ReturnType<typeof noEarlierThan>};
    if(index>0){
      const previous=ticket.itinerary[index-1];
      const wait=this.schedule.stop(event.stop).minimum+(coupon.transfer?.minutes??0);
      lower={threshold:previous.arrive+wait,verdict:noEarlierThan(win,previous.arrive+wait)};
    }else{
      lower={threshold:ticket.issued,verdict:noEarlierThan(win,ticket.issued)};
    }
    return {clock,window:win,departure,lower,previous:index>0?ticket.itinerary[index-1]:null};
  }

  private finalizeBoarding(ticket:Ticket,index:number,event:Swipe,basis:ClockBasis,win:TimeWindow){
    const coupon=ticket.itinerary[index];
    this.loads.apply({segment:coupon.segment,use:ticket.load},"board");
    const list=[...ticket.itinerary];
    list[index]={...coupon,state:"boarded",usedAt:event.at,evidence:event.point,
      origin:basis.source,window:win,clock:basis,swipe:event};
    const complete=list.every(ride=>ride.state==="boarded");
    this.byId.set(ticket.id,{...ticket,itinerary:list,
      status:complete?"complete":"open",change:event.point});
  }

  private markDisputed(ticket:Ticket,index:number,event:Swipe,basis:ClockBasis,win:TimeWindow){
    const list=[...ticket.itinerary];
    list[index]={...list[index],state:"disputed",usedAt:event.at,evidence:event.point,
      origin:basis.source,window:win,clock:basis,swipe:event};
    this.byId.set(ticket.id,{...ticket,itinerary:list,status:"disputed",change:event.point});
  }

  board(event:Swipe,origin:Source){
    const byte=event.point.from;
    check(origin.boarding.includes(event.trip),"onboard_source",byte,"该来源无权核销此班次");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    check(ticket.status==="open"||ticket.status==="disputed","ticket_closed",byte,"车票已经结束办理");
    const current=progress(ticket);
    const coupon=ticket.itinerary[current];
    check(coupon&&coupon.segment.trip===event.trip&&coupon.from===event.stop,"coupon",byte,"车次或上车站点与票段不一致");
    check(!ticket.load.chairs||event.chairReady,"chair_unready",byte,"车载未确认可接收无障碍乘客");
    const result=this.assess(ticket,coupon,current,event,origin);
    if(current>0) check(result.previous?.state==="boarded","transfer_time",byte,"当前乘客尚未完成上一段换乘");
    // 可确定越界：点时刻下本就该拒绝，沿用原错误，不写入任何状态。
    if(result.departure==="outside") check(false,"boarding_time",byte,"核销晚于本班发车");
    if(result.lower.verdict==="outside"){
      const codeName=current>0?"transfer_time":"boarding_time";
      const message=current>0?"当前乘客尚未完成上一段换乘":"上车不能早于出票";
      check(false,codeName,byte,message);
    }
    // 任一门槛仍含两种可能：保留为争议，席位不释放，等待独立证据或校时收口。
    if(result.departure==="straddle"||result.lower.verdict==="straddle"){
      this.markDisputed(ticket,current,event,result.clock,result.window);
      return;
    }
    this.finalizeBoarding(ticket,current,event,result.clock,result.window);
  }

  // 校时材料：只允许在登记容差内、且只能收窄已验证偏差；同输入幂等，禁止放宽反复改变办结。
  calibrate(event:ClockCheck){
    const byte=event.point.from;
    const registered=this.schedule.origin(event.source,byte);
    const basis=this.basis(event.source);
    const next={early:event.early,late:event.late};
    const outcome=narrow(basis.verified,next,registered.clock);
    check(outcome!=="outside_tolerance","clock_outside",byte,"校时偏差超出该来源登记的允许范围");
    check(outcome!=="widened","clock_widened",byte,"校时材料不得放宽已验证的时钟偏差");
    if(outcome==="same") return;
    basis.verified=next;
    basis.point=event.point;
    this.sweepAfterClock(event);
  }

  // 校时收窄后，重估受影响的争议票段；确定性结论立即收口，仍跨线则继续保留争议。
  private sweepAfterClock(event:ClockCheck){
    for(const ticket of [...this.byId.values()]){
      const index=ticket.itinerary.findIndex(c=>c.state==="disputed"&&c.origin===event.source);
      if(index<0) continue;
      const coupon=ticket.itinerary[index];
      const swipe=coupon.swipe;
      if(!swipe) continue;
      const result=this.assess(ticket,coupon,index,swipe,this.schedule.origin(event.source));
      if(result.departure==="outside"||result.lower.verdict==="outside"){
        // 收口为错过：保留原始车载刷票点位作为时刻依据，校时依据在 clock 中可查，再释放后续预留。
        const list=[...ticket.itinerary];
        for(let i=index;i<list.length;i++){
          const ride=list[i];
          if(ride.state!=="reserved"&&ride.state!=="disputed") continue;
          this.loads.apply({segment:ride.segment,use:ticket.load},"release");
          if(i===index) list[i]={...ride,state:"missed",window:result.window,clock:result.clock};
          else list[i]={...ride,state:"released",usedAt:swipe.at,evidence:event.point};
        }
        this.byId.set(ticket.id,{...ticket,itinerary:list,status:"missed",change:event.point});
      }else if(result.departure==="inside"&&result.lower.verdict==="inside"){
        this.finalizeBoarding(ticket,index,swipe,result.clock,result.window);
      }else{
        const list=[...ticket.itinerary];
        list[index]={...coupon,window:result.window,clock:result.clock};
        this.byId.set(ticket.id,{...ticket,itinerary:list});
      }
    }
  }

  inspect(now:number){
    check(now>=this.clock,"event_time",0,"查询时间早于已接收的最后事件");
    return [...this.byId.values()].map(ticket=>{
      const index=progress(ticket);
      const coupon=index<0?null:ticket.itinerary[index];
      const held=coupon?.state==="reserved";
      return {id:ticket.id,status:ticket.status,party:ticket.party,
        next:index<0?null:ticket.itinerary[index].segment.trip,
        noShow:ticket.status==="open"&&held&&coupon!.depart<now};
    });
  }
}

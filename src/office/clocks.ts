import {order} from "../stream/values.js";
import {type Intake} from "./intake.js";
import {effective} from "../ride/clock.js";

// 值班台查看各来源的时钟偏差：现场登记的允许范围、已送达校时材料收窄后的偏差及其原始点位。
export function clocks(data:Intake,only?:string){
  const schedule=data.desk.schedule;
  if(only) schedule.origin(only);
  const rows=schedule.catalogue().sources
    .filter(s=>!only||s.id===only)
    .map(s=>{
      const basis=data.desk.tickets.clocks.get(s.id);
      return {
        source:s.id,dispatch:s.dispatch,boarding:s.boarding,
        allowed:s.clock,
        verified:basis?.verified??null,
        effective:effective(basis??{source:s.id,allowed:s.clock,verified:null,point:null}),
        calibration:basis?.point??null,
        status:basis?.verified?"calibrated":"tolerance_only"
      };
    })
    .sort((a,b)=>order(a.source,b.source));
  return {rows,fault:data.fault};
}

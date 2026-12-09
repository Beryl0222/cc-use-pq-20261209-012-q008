import {type Point} from "../stream/table.js";
import {type ClockTolerance} from "../network/timetable.js";

// 一台时钟的偏差认定：允许范围来自现场登记，verified 是后续校时材料收窄后的已验证偏差。
export type ClockBasis={
  source:string;
  allowed:ClockTolerance;
  verified:ClockTolerance|null;
  point:Point|null;
};

// 读数所在时钟的有效偏差；尚未收到校时材料时只能采用登记的允许范围。
export function effective(clock:ClockBasis):ClockTolerance{
  return clock.verified??clock.allowed;
}

// 把一个由偏差时钟读到的点时刻，换算为真实时刻的闭区间，绝不坍缩成单个点。
export function windowOf(reading:number,clock:ClockBasis){
  const skew=effective(clock);
  return {earliest:reading-skew.early,latest:reading+skew.late};
}

// 真实时刻区间相对门槛的三态认定（上界：真实时刻须不晚于门槛，如发车时点）。
// inside  整个区间不晚于门槛，可确定赶上；
// outside 整个区间晚于门槛，可确定未赶上；
// straddle 区间同时含赶上与未赶上两种可能，必须保留为争议。
export type WindowVerdict="inside"|"outside"|"straddle";
export function verdict(win:{earliest:number;latest:number},threshold:number):WindowVerdict{
  if(win.latest<=threshold) return "inside";
  if(win.earliest>threshold) return "outside";
  return "straddle";
}

// 下界认定（真实时刻须不早于门槛，如出票时点、换乘走完进站通道的最早时点）。
// inside   整个区间不早于门槛，可确定满足；
// outside  整个区间仍早于门槛，可确定不满足；
// straddle 区间同时含满足与不满足两种可能，必须保留为争议。
export function noEarlierThan(win:{earliest:number;latest:number},threshold:number):WindowVerdict{
  if(win.earliest>=threshold) return "inside";
  if(win.latest<threshold) return "outside";
  return "straddle";
}
// 校时材料只能在允许范围内、且只能收窄已验证偏差；同输入幂等，禁止放宽。
export function narrow(current:ClockTolerance|null,next:ClockTolerance,allowed:ClockTolerance){
  if(next.early>allowed.early||next.late>allowed.late) return "outside_tolerance";
  if(current){
    if(next.early===current.early&&next.late===current.late) return "same";
    if(next.early>current.early||next.late>current.late) return "widened";
  }
  return "narrowed";
}

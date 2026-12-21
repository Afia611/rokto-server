/** Aggregate time windows are based on Bangladesh local calendar days. */
export type AnalyticsPeriod = "daily" | "weekly" | "monthly";
const day=86400000;
const offset=6*3600000;
export function analyticsWindows(period:AnalyticsPeriod,now=new Date()){
  const local=new Date(now.getTime()+offset);
  const today=Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate());
  const firstWeek=today-((local.getUTCDay()+6)%7)*day;
  const windows:{label:string;start:Date;end:Date}[]=[];
  const count=period==="daily"?7:period==="weekly"?8:6;
  for(let i=count-1;i>=0;i--){
    const start=period==="daily"?today-i*day:period==="weekly"?firstWeek-i*7*day:Date.UTC(local.getUTCFullYear(),local.getUTCMonth()-i,1);
    const end=period==="monthly"?Date.UTC(new Date(start).getUTCFullYear(),new Date(start).getUTCMonth()+1,1):start+(period==="daily"?day:7*day);
    const label=new Intl.DateTimeFormat("en-GB",{timeZone:"UTC",...(period==="monthly"?{month:"short",year:"numeric"}:{day:"numeric",month:"short"})}).format(new Date(start));
    windows.push({label,start:new Date(start-offset),end:new Date(end-offset)});
  }
  return windows;
}

import {useEffect,useRef,useState} from "react";
import {api,ManualSourcePause} from "../api";
// This read-only deadline releases the UI wait, not the native IPC operation.
// It is never used for recovery writes or as evidence that a write was cancelled.
const LOCAL_READ_TIMEOUT_MS = 30_000;
async function readWithLocalDeadline<T>(operation: Promise<T>, clock: Pick<Window, "setTimeout" | "clearTimeout">): Promise<T> {
 let timer: number | undefined;
 try {
  const deadline = new Promise<never>((_, reject) => {
   timer = clock.setTimeout(() => reject("local_read_timeout"), LOCAL_READ_TIMEOUT_MS);
  });
  return await Promise.race([operation, deadline]);
 } finally { if (timer !== undefined) clock.clearTimeout(timer); }
}
const names:Record<string,string>={bing_rss:"Bing（RSS／网页）",tavily:"Tavily",brave:"Brave",sear_xng:"SearXNG",duckduckgo:"DuckDuckGo",npm_registry:"npm Registry",hacker_news:"Hacker News",stack_overflow:"Stack Overflow",mdn_mcp:"MDN MCP"};
export function validPauses(value:unknown):value is ManualSourcePause[]{
 if(!Array.isArray(value)||value.length>2)return false;const seen=new Set<string>();
 return value.every(v=>{if(!v||typeof v.source!=="string"||!Object.prototype.hasOwnProperty.call(names,v.source)||seen.has(v.source)||!["paused","pause_pending","not_paused","unavailable"].includes(v.state)||typeof v.can_resume!=="boolean"
 ||v.revision!==null&&(typeof v.revision!=="string"||!/^[0-9a-f]{32}$/.test(v.revision))||v.reason!==null&&!["http_429","http_503","challenge"].includes(v.reason))return false;
 seen.add(v.source);return v.can_resume===(v.state==="paused"&&v.revision!==null)&&(v.state!=="paused"||v.reason!==null)&&(v.state!=="pause_pending"&&v.state!=="unavailable"||v.revision===null&&!v.can_resume);});
}
export default function ManualSourcePauses({pauseScope,disabled,onRereadSettings,canInteract,epoch=0,isEpochCurrent}:{pauseScope:string|null;disabled:boolean;onRereadSettings:()=>void;canInteract?:()=>boolean;epoch?:number;isEpochCurrent?:()=>boolean}){
 const [rows,setRows]=useState<ManualSourcePause[]|null>(null),[busy,setBusy]=useState(false);
 const [error,setError]=useState<{scope:string;text:string;refreshSettings:boolean}|null>(null);
 const [rowScope,setRowScope]=useState<string|null>(null),[stale,setStale]=useState(false);
 const readButton=useRef<HTMLButtonElement>(null);
 const alive=useRef(false),flight=useRef(false),generation=useRef(0),current=useRef(pauseScope),staleFence=useRef(false),seenEpoch=useRef(epoch);current.current=pauseScope;
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;generation.current++;};},[]);
 useEffect(()=>{generation.current++;staleFence.current=false;setRows(null);setRowScope(null);setStale(false);setError(null);},[pauseScope]);
 useEffect(()=>{if(seenEpoch.current!==epoch){seenEpoch.current=epoch;generation.current++;staleFence.current=true;setStale(true);}},[epoch]);
 const active=(job:number,scope:string)=>alive.current&&job===generation.current&&scope===current.current&&(!isEpochCurrent||isEpochCurrent());
 const unavailable=disabled||pauseScope===null;
 const currentError=error?.scope===pauseScope?error:null;
 const allowed=()=>!unavailable&&(!canInteract||canInteract())&&(!isEpochCurrent||isEpochCurrent())&&epoch===seenEpoch.current&&pauseScope===current.current;
 const reportedFailure=(scope:string,cause:unknown,resume:boolean)=>{
  staleFence.current=true;setStale(true);
  if(!resume&&cause==="local_read_timeout"){
   setError({scope,text:"暂停状态读取等待超时，原读取可能仍在执行。请重新读取暂停状态。",refreshSettings:false});
   return;
  }
  const unknown=cause==="search_pause_recovery_outcome_unknown";
  const refreshSettings=unknown||cause==="search_configuration_changed"||cause==="search_pause_scope_required";
  const text=refreshSettings
   ? unknown?"原目标的恢复结果未确认，搜索设置已变化。未自动重试。":"搜索设置已变化或未确认，暂停状态不可用。未自动重试。"
   : resume?"恢复结果未能确认或源状态已变化，请先重新读取；未自动重试。":"暂停状态未能确认，未自动重试。";
  setError({scope,text,refreshSettings});
 };
 const read=async()=>{const scope=pauseScope;if(!scope||!allowed()||flight.current)return;
  if(currentError?.refreshSettings){onRereadSettings();return;}
  flight.current=true;setBusy(true);const job=++generation.current;
  // The deadline releases this read wait while the original IPC may still run.
  try{const value=await readWithLocalDeadline(api.getSearchSourcePauses(scope),window);if(!active(job,scope))return;if(!validPauses(value))throw Error();staleFence.current=false;setRows(value);setRowScope(scope);setStale(false);setError(null);}
  catch(cause){if(active(job,scope))reportedFailure(scope,cause,false);}finally{flight.current=false;if(alive.current)setBusy(false);}};
 const resume=async(row:ManualSourcePause,origin:HTMLButtonElement)=>{const scope=pauseScope;if(!scope||!allowed()||flight.current||staleFence.current||rowScope!==current.current||!row.can_resume||!row.revision)return;flight.current=true;setBusy(true);const job=++generation.current;
  const returnToRead=()=>{if(document.hasFocus()&&document.activeElement===origin)readButton.current?.focus();};
  try{const value=await api.resumeSearchSourcePause(scope,row.source,row.revision);if(!active(job,scope))return;if(!validPauses([value])||value.source!==row.source)throw Error();if(!value.can_resume)returnToRead();staleFence.current=false;setRows(v=>v?.map(old=>old.source===row.source?value:old)??null);setStale(false);setError(null);}
  catch(cause){if(active(job,scope)){returnToRead();reportedFailure(scope,cause,true);}}finally{flight.current=false;if(alive.current)setBusy(false);}};
 return <section className="manual-source-pauses" aria-label="搜索源人工暂停"><h4>搜索源人工暂停</h4>
  <p>无可靠等待时间的 429、503 或挑战页会暂停对应源。恢复只解除这项暂停，不发查询，不解除配额、未知请求或已有等待；其他源继续遵守自己的准入。</p>
  <button ref={readButton} type="button" disabled={unavailable} aria-disabled={busy} onClick={()=>void read()}>{currentError?.refreshSettings?"重新读取搜索设置":"读取当前选中源的暂停状态"}</button>
  {pauseScope===null&&<p role="note">当前设置未提供可核验的暂停目标，暂停读取和恢复不可用。</p>}
  {busy&&<p role="status">正在处理本机源暂停状态。</p>}{currentError&&<p role="alert">{currentError.text}</p>}
  {rows&&rowScope===pauseScope&&(stale||unavailable)&&<p role="status">上次读取的暂停快照，当前状态未确认；请重新读取后再恢复。</p>}
  {rows&&rowScope===pauseScope&&<ul>{rows.map(row=><li key={row.source}>{names[row.source]}：{row.state==="paused"?"已持久暂停":row.state==="pause_pending"?"暂停提交中，暂不可恢复":row.state==="unavailable"?"状态无法确认":"无人工暂停（不代表可立即请求）"}
   <button type="button" disabled={unavailable||stale||!row.can_resume} aria-disabled={busy} onClick={event=>void resume(row,event.currentTarget)} aria-label={`显式恢复 ${names[row.source]}`}>仅解除此源人工暂停</button></li>)}</ul>}
 </section>;
}

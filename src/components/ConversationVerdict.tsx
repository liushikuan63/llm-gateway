import type {ConversationTaskRef,ConversationVerdictOutcome} from "../api";
import type {ConversationVerdictOwner} from "../pages/conversationLease";

const label:Record<ConversationVerdictOutcome,string>={met_need:"满足需求",did_not_meet_need:"未满足需求",unsure:"不确定"};
export default function ConversationVerdict({task,scope,owner}:{task:ConversationTaskRef;scope:string;owner:ConversationVerdictOwner}){
 const state=owner.entry(task,scope),view=state.view;
 const outcome=state.draft ? state.draft.outcome : view?.state==="reviewed" ? view.outcome : undefined;
 const choice=outcome===undefined?"":outcome===null?"clear":outcome;
 const blocked=state.busy!==null||state.pendingWrite||state.unknownWrite;
 const choose=(value:string)=>owner.choose(task,scope,value==="clear"?null:value===""?undefined:value as ConversationVerdictOutcome);
 return <section aria-label="人工会话终评" data-testid="conversation-verdict" className="card">
  <h4>人工会话终评</h4>
  <p>这是针对当前会话归组成员的人工结论，按会话范围与修订号追加保存；不修改请求级反馈、模型质量分或费用。</p>
  <button type="button" disabled={state.busy!==null||state.pendingWrite||!!(view&&state.draft)} onClick={()=>void owner.read(task,scope)}>读取终评与当前会话范围</button>
  {state.busy&&<p role="status">正在处理本机会话终评。</p>}
  {state.pendingWrite&&state.busy===null&&<p role="status">等待原保存操作结束；该操作未被取消，不会自动重试。</p>}
  {state.error&&<p role="alert">{state.error}</p>}
  {state.unknownWrite&&<p>写入结果仍未知；重新读取前不会再次提交。</p>}
  {!view&&<p>尚未确认当前会话范围和终评，请显式读取。</p>}
  {view&&<>
   <p>修订 {view.revision}；当前成员 {view.membership.slice(0,8)}；末条请求 #{view.through_request_id}。</p>
   {view.state==="continued"&&<p role="status">会话成员已变化；上一范围的结论：{view.outcome===null?"已明确清除":label[view.outcome]}。请为当前范围重新选择。</p>}
   {view.state==="reviewed"&&view.outcome&&<p>已保存结论：{label[view.outcome]}；来源为本机人工记录。</p>}
   {view.state==="unreviewed"&&view.revision>0&&<p>当前修订已明确清除终评。</p>}
   <label>任务结果
    <select aria-label="任务结果" value={choice} disabled={blocked} onChange={event=>choose(event.target.value)}>
     <option value="">请选择</option>
     <option value="met_need">满足需求</option>
     <option value="did_not_meet_need">未满足需求</option>
     <option value="unsure">不确定</option>
     <option value="clear">明确清除终评</option>
    </select>
   </label>
   {state.draft&&<>
    <p>本地选择尚未确认，不代表已保存结论。</p>
    <button type="button" disabled={blocked} onClick={()=>owner.choose(task,scope,undefined)}>采用当前读取结果</button>
   </>}
   <button type="button" disabled={!state.draft||blocked} onClick={()=>void owner.save(task,scope)}>保存人工终评</button>
  </>}
 </section>;
}

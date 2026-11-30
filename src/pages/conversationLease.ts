import {useReducer,useRef} from "react";
import {api,type ConversationTaskRef,type ConversationVerdictInput,type ConversationVerdictOutcome,type ConversationVerdictView} from "../api";
import type {ClientUsageReviewNavigation} from "./ClientUsageReview";

export type VerdictChoice = ConversationVerdictOutcome | null | undefined;
type Draft = {outcome: Exclude<VerdictChoice,undefined>; revision: number; membership: string};
type Entry = {view: ConversationVerdictView | null; draft: Draft | null; busy: "read" | "write" | null; error: string | null};
type Selection = {key: string; taskKey: string; epoch: number; release: () => void};

export type ConversationVerdictOwner = {
 select(task: ConversationTaskRef, scope: string): () => void;
 clearSelection(): void;
 entry(task: ConversationTaskRef, scope: string): Entry & {pendingWrite: boolean; unknownWrite: boolean};
 read(task: ConversationTaskRef, scope: string): Promise<void>;
 choose(task: ConversationTaskRef, scope: string, outcome: VerdictChoice): void;
 save(task: ConversationTaskRef, scope: string): Promise<void>;
};

const EMPTY: Entry = {view:null,draft:null,busy:null,error:null};
const DEADLINE_MS = 30_000;
const TIMEOUT = Symbol("local-verdict-deadline");
const taskKey = (task: ConversationTaskRef) => JSON.stringify([task.session_id,task.group_id]);
const keyOf = (task: ConversationTaskRef, scope: string) => JSON.stringify([scope,task.session_id,task.group_id]);
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validView(value: ConversationVerdictView, task: ConversationTaskRef): boolean {
 if (!value || value.task?.group_id !== task.group_id || value.task?.session_id !== task.session_id
  || !count(value.revision) || !count(value.through_request_id) || value.through_request_id === 0
  || !digest(value.membership)
  || (value.outcome !== null && !["met_need","did_not_meet_need","unsure"].includes(value.outcome))) return false;
 if (value.revision === 0) return value.outcome === null && value.source === null
  && value.recorded_at_ms === null && value.evaluated_membership === null && value.state === "unreviewed";
 return value.source === "local_user" && count(value.recorded_at_ms) && digest(value.evaluated_membership)
  && value.state === (value.evaluated_membership !== value.membership ? "continued" : value.outcome === null ? "unreviewed" : "reviewed");
}

function confirmsWrite(value: ConversationVerdictView, input: ConversationVerdictInput, through: number): boolean {
 return validView(value,input.task) && value.revision === input.expected_revision + 1
  && value.membership === input.membership && value.evaluated_membership === input.membership
  && value.through_request_id === through && value.outcome === input.outcome;
}

function matchesDraft(draft: Draft, view: ConversationVerdictView): boolean {
 return draft.revision === view.revision && draft.membership === view.membership;
}

async function withDeadline<T>(operation: Promise<T>): Promise<T> {
 let timer: ReturnType<typeof setTimeout> | undefined;
 try {
  return await Promise.race([operation,new Promise<never>((_,reject) => {
   timer = setTimeout(() => reject(TIMEOUT),DEADLINE_MS);
  })]);
 } finally {
  clearTimeout(timer);
 }
}

const errorText = (error: unknown) => typeof error === "string" ? error : error instanceof Error ? error.message : "";
function friendly(error: unknown) {
 switch (errorText(error)) {
  case "task_invalid_input": return "终评参数无效，当前操作未保存。";
  case "task_unavailable": return "会话范围已不可确认，请重新读取会话任务。";
  case "task_conflict": return "会话范围或修订已变化；请重新读取并再次选择后保存。";
  case "task_storage_failed": return "本机会话终评读取或保存失败，请重新读取确认当前状态。";
  default: return "终评结果不可确认；请重新读取后再操作。";
 }
}

/** Keep drafts above StatsContent's navigation unmount. A displayed projection
 * and its callbacks belong only to the current selection and navigation epoch. */
export function useConversationVerdictOwner(navigation: ClientUsageReviewNavigation): ConversationVerdictOwner {
 const [,publish] = useReducer((version: number) => version + 1,0);
 const entries = useRef(new Map<string,Entry>());
 const selected = useRef<Selection | null>(null);
 // The database scope is the full task, regardless of the UI's audit filter.
 const pending = useRef(new Set<string>());
 const unknown = useRef(new Set<string>());
 const valueOf = (key: string) => entries.current.get(key) ?? EMPTY;
 const update = (key: string, value: Entry) => {
  if (!value.view && !value.draft && !value.busy && !value.error) entries.current.delete(key);
  else entries.current.set(key,value);
  publish();
 };
 const navigationCurrent = (epoch: number) => navigation.isActive() && navigation.getNavigationIntent() === epoch;
 const isCurrent = (selection: Selection) => selected.current === selection && navigationCurrent(selection.epoch);
 const selectionFor = (task: ConversationTaskRef, scope: string) => {
  const selection = selected.current;
  return selection && selection.key === keyOf(task,scope) && isCurrent(selection) ? selection : null;
 };
 const clearSelection = () => selected.current?.release();

 function select(task: ConversationTaskRef, scope: string) {
  const key = keyOf(task,scope), fullTask = taskKey(task), epoch = navigation.navigationEpoch;
  if (!navigation.active || !navigationCurrent(epoch)) return () => {};
  const prior = selected.current;
  if (prior?.key === key && isCurrent(prior)) return prior.release;
  clearSelection();
  const selection: Selection = {key,taskKey:fullTask,epoch,release:() => {
   if (selected.current !== selection) return;
   selected.current = null;
   const entry = valueOf(key);
   if (entry.busy === "write") unknown.current.add(fullTask);
   update(key,{view:null,draft:entry.draft,busy:null,error:null});
  }};
  selected.current = selection;
  return selection.release;
 }

 async function read(task: ConversationTaskRef, scope: string) {
  const selection = selectionFor(task,scope);
  if (!selection || pending.current.has(selection.taskKey)) return;
  const {key} = selection, prior = valueOf(key);
  if (prior.busy || (prior.draft && prior.view)) return;
  update(key,{...prior,busy:"read",error:null});
  try {
   const view = await withDeadline(api.getConversationVerdict(task));
   if (!isCurrent(selection)) return;
   if (!validView(view,task)) throw new Error("invalid_conversation_verdict_projection");
   unknown.current.delete(selection.taskKey);
   update(key,{view,draft:prior.draft && matchesDraft(prior.draft,view) ? prior.draft : null,busy:null,error:null});
  } catch (error) {
   if (isCurrent(selection)) update(key,{...prior,view:null,busy:null,error:error === TIMEOUT
    ? "读取终评超过30秒；结果未知，请再次显式读取。" : friendly(error)});
  }
 }

 function choose(task: ConversationTaskRef, scope: string, outcome: VerdictChoice) {
  const selection = selectionFor(task,scope);
  if (!selection || pending.current.has(selection.taskKey) || unknown.current.has(selection.taskKey)) return;
  const prior = valueOf(selection.key);
  if (!prior.view || prior.busy) return;
  const {revision,membership} = prior.view;
  update(selection.key,{...prior,draft:outcome === undefined ? null : {outcome,revision,membership},error:null});
 }

 async function save(task: ConversationTaskRef, scope: string) {
  const selection = selectionFor(task,scope);
  if (!selection || pending.current.has(selection.taskKey) || unknown.current.has(selection.taskKey)) return;
  const {key,taskKey:fullTask} = selection, prior = valueOf(key);
  if (!prior.view || !prior.draft || prior.busy || !matchesDraft(prior.draft,prior.view)) return;
  const {revision:expected_revision,membership,outcome} = prior.draft;
  const input: ConversationVerdictInput = {task,expected_revision,membership,outcome};
  pending.current.add(fullTask);
  update(key,{...prior,busy:"write",error:null});
  // A local timeout or a detached view does not cancel IPC. Only this promise
  // releases the task's write lease, and its late result cannot publish a view.
  const operation = async () => {
   try { return await api.setConversationVerdict(input); }
   finally { pending.current.delete(fullTask); publish(); }
  };
  try {
   const view = await withDeadline(operation());
   if (!isCurrent(selection)) return;
   if (!confirmsWrite(view,input,prior.view.through_request_id)) throw new Error("invalid_conversation_verdict_receipt");
   update(key,{view,draft:null,busy:null,error:null});
  } catch (error) {
   if (!isCurrent(selection)) return;
   const code = errorText(error);
   const rejected = code === "task_conflict" || code === "task_invalid_input" || code === "task_unavailable";
   if (!rejected) unknown.current.add(fullTask);
   update(key,{view:null,draft:code === "task_conflict" ? null : prior.draft,busy:null,error:error === TIMEOUT
    ? "保存超过30秒，提交结果未知；请重新读取确认，不会自动重试。"
    : rejected ? friendly(error) : "保存结果不可确认；请重新读取确认，不会自动重试。"});
  }
 }

 return {
  select,clearSelection,read,choose,save,
  entry(task,scope) {
   const fullTask = taskKey(task);
   return {...valueOf(keyOf(task,scope)),pendingWrite:pending.current.has(fullTask),unknownWrite:unknown.current.has(fullTask)};
  },
 };
}

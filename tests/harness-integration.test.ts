import "./setup-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCAL_USER as uid, user } from "../server/store/db.ts";
import { registerJobExecutor, recoverJobsOnStartup, tickJobs } from "../server/jobs/runner.ts";
import { queuePrivateDraft, runPrivateDraft } from "../server/jobs/private-draft.ts";
import { decideJobReview } from "../server/jobs/reviews.ts";
import { createJobDefinition, createJobOccurrence, getJobDetail } from "../server/jobs/store.ts";
import { prepareAndPersistEffect } from "../server/jobs/effects.ts";
import { activateProcedure, proposeManualProcedure } from "../server/learning/store.ts";
import { admitAutomation } from "../server/engine/budget.ts";
import { effectiveChatModel } from "../server/disclosure/model-transfer.ts";
import type { Chat, ChatMessage } from "../shared/types.ts";

const state = user(uid);
const chat: Chat = {id:"chat_fixture",title:"Weekly update",projectId:null,createdAt:1,updatedAt:1,model:null,
  pinned:false,memoryPaused:false,running:false,waiting:null,preview:""};
state.chats.push(chat);
const msg: ChatMessage = {id:"msg_fixture_0001",chatId:chat.id,role:"assistant",createdAt:1,status:"done",
  text:"## Open decisions\nChoose date\n## Highlights\nWork complete\n## Next steps\nPlan meeting"};
state.messages[chat.id] = [msg];

test("learning refuses absent or changed evidence", () => {
  state.settings.memoryEnabled = true;
  const input = {title:"Project decisions report"};
  assert.equal(proposeManualProcedure(uid,chat.id,undefined,input).ok,false);
  const proposal = proposeManualProcedure(uid,chat.id,msg.id,input);
  assert.ok(proposal.ok);
  msg.text += " revised";
  const attempt = activateProcedure(uid,{candidateId:proposal.candidate.id,scope:"personal",projectId:null,via:"click",expectedRevision:1});
  assert.equal(attempt.ok,false);
});

test("private weekly draft survives two restarts and accepts exactly the edited version", async t => {
  t.after(registerJobExecutor("chat",runPrivateDraft));
  const occ = queuePrivateDraft(uid,chat.id,msg.id);
  assert.ok(occ);
  assert.equal(queuePrivateDraft(uid,chat.id,msg.id)?.runId,occ.runId);
  recoverJobsOnStartup(uid);
  assert.equal((await tickJobs(uid)).admitted,1);
  const detail = () => getJobDetail(uid,occ.runId)!;
  assert.equal(detail().occurrence.state,"waiting-approval");
  const editedContent = msg.text + " approved edit";
  const decide = (choice:"edit"|"approve") => decideJobReview(uid,occ.runId,{
    choice,via:"click",reviewId:detail().reviews.at(-1)!.reviewId,requestId:choice,
    editedContent,expectedRevision:detail().occurrence.revision,
  });
  assert.equal(decide("edit").status,200);
  recoverJobsOnStartup(uid);
  assert.equal(decide("approve").status,200);
  recoverJobsOnStartup(uid);
  await tickJobs(uid);
  assert.equal(detail().occurrence.state,"completed");
  assert.equal(detail().checkpoint?.validatedArtifacts[0]?.preview,editedContent);
  assert.equal(detail().effects.length,0);
  const prev = state.jobs;
  await tickJobs(uid);
  assert.equal(state.jobs,prev);
});

test("deadline never clears the unresolved effect barrier", async () => {
  const def = createJobDefinition(uid,{origin:"manual",projectId:null,title:"Fixture",goal:"Check",trigger:{kind:"manual"}});
  const occ = createJobOccurrence(uid,def.jobId,"one",{initialState:"running",now:1,deadlineAt:10})!.occurrence;
  const effect = {runId:occ.runId,stepId:"send",operationClass:"non-repeatable" as const,targetRef:"lead@example.test",payload:{},now:2};
  assert.ok(prepareAndPersistEffect(uid,effect).ok);
  assert.equal(prepareAndPersistEffect(uid,effect).ok,false);
  await tickJobs(uid,11);
  recoverJobsOnStartup(uid,{now:12});
  assert.equal(getJobDetail(uid,occ.runId)?.occurrence.state,"uncertain");
  assert.equal(createJobOccurrence(uid,def.jobId,"two")?.occurrence.state,"blocked");
});

test("pin wins over default and daily budgets fail closed for unpriced remote calls", () => {
  state.settings.defaultModel = {provider:"fixture",id:"A"};
  const pinnedRoute = {provider:"fixture",id:"B"};
  assert.deepEqual(effectiveChatModel(state,{...chat,pinnedRoute}),pinnedRoute);
  state.settings.automationBudget = {dayKey:"",timezone:"UTC",resetHour:0,usedTodayRuns:0,usedTodayCostMicros:0,maxRunsPerDay:1,maxCostMicros:100};
  assert.throws(()=>admitAutomation(state.settings,false),/Unknown model cost/);
  admitAutomation(state.settings,true);
  assert.throws(()=>admitAutomation(state.settings,true),/run limit/);
});

test("the saved route matches the adapter that actually ran and two verified drafts yield one suggestion", async () => {
  const {registerModelProvider} = await import("../server/core/providers.ts");
  const {sendMessage,onRunCompleted} = await import("../server/engine/run.ts");
  const {RunSession} = await import("../server/engine/session.ts");
  const {setLearningSettings} = await import("../server/learning/store.ts");
  state.settings.memoryEnabled = true;
  setLearningSettings(uid,{autoSuggestEnabled:true});
  const pinnedRoute = {provider:"fixture-b",id:"model-b"};
  const fresh = {...chat,id:"route_fixture",pinnedRoute,privateSources:[]};
  state.chats.push(fresh);
  state.messages[fresh.id] = [];
  state.transcripts[fresh.id] = [];
  state.settings.defaultModel = {provider:"fixture-a",id:"model-a"};
  const called:string[] = [];
  for (const ref of [state.settings.defaultModel,pinnedRoute]) {
    const model = {...ref,name:"Fixture"};
    registerModelProvider({
      id:ref.provider,displayName:"Fixture",localOnly:true,order:1,
      allModels:()=>[model],modelInfo:()=>model,
      listInfo:async()=>({id:ref.provider,name:"Fixture",product:"Fixture",tagline:"",routes:[],models:[model],status:"ready"}),
      verify:async()=>({ok:true}),removeKey:async()=>{},completeOnce:async()=>"{}",
      runTurn:async({session},_mode,id)=>{
        called.push(ref.provider+"/"+id);
        assert.ok(session instanceof RunSession);
        session.textDelta(msg.text+" "+called.length);
        return {failure:null};
      }
    });
  }
  for (let i=0;i<2;i++) {
    await new Promise<void>((resolve,reject) => {
      const done = onRunCompleted(info => {
        if (info.chatId !== fresh.id) return;
        done();
        resolve();
      });
      if (!sendMessage(uid,fresh.id,{text:"Draft my weekly project update"}).ok) {
        done();
        reject(new Error("Turn failed to start"));
      }
    });
    assert.deepEqual(state.messages[fresh.id]!.at(-1)?.routeDecision?.selected,pinnedRoute);
  }
  assert.deepEqual(called,["fixture-b/model-b","fixture-b/model-b"]);
  assert.equal(state.learning?.candidates.filter(c=>c.sourceChatId===fresh.id).length,1);
});

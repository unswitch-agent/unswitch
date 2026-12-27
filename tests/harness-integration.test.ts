import "./setup-env.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { flush, LOCAL_USER as uid, user } from "../server/store/db.ts";
import { registerJobExecutor, recoverJobsOnStartup, tickJobs } from "../server/jobs/runner.ts";
import { queuePrivateDraft, runPrivateDraft } from "../server/jobs/private-draft.ts";
import { decideJobReview } from "../server/jobs/reviews.ts";
import { createJobDefinition, createJobOccurrence, getJobDetail } from "../server/jobs/store.ts";
import { prepareAndPersistEffect } from "../server/jobs/effects.ts";
import { activateProcedure, proposeManualProcedure } from "../server/learning/store.ts";
import { admitAutomation } from "../server/engine/budget.ts";
import { effectiveChatModel } from "../server/disclosure/model-transfer.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { modelInfoFor, registerModelProvider, type ModelProviderAdapter } from "../server/core/providers.ts";
import { isRunning, onRunCompleted, redirectRun, retry, type RunCompletedInfo, sendMessage, stopRun } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import type { Chat, ChatMessage, ModelInfo, ModelRef } from "../shared/types.ts";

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

type RunTurn = ModelProviderAdapter["runTurn"];

function fixtureProvider(id: string, runTurn: RunTurn, extra: Partial<ModelInfo> = {}, localOnly = false): ModelRef {
  const model = {provider:id,id:"model",name:id+" model",...extra};
  registerModelProvider({
    id,displayName:id,localOnly,order:1,allModels:()=>[model],modelInfo:()=>model,
    listInfo:async()=>({id,name:id,product:"Fixture",tagline:"",routes:[],models:[model],status:"ready",localOnly}),
    verify:async()=>({ok:true}),removeKey:async()=>{},completeOnce:async()=>"{}",runTurn,
  });
  return {provider:id,id:model.id};
}

function fixtureChat(id: string, model: ModelRef | null): Chat {
  const added: Chat = {...chat,id,model,memoryPaused:true};
  state.chats.push(added);
  state.messages[id] = [];
  return added;
}

/** Resolves with every result reported for the chat once it has been quiet for a moment. */
async function results(chatId: string, count: number) {
  const seen: RunCompletedInfo[] = [];
  const off = onRunCompleted(info => { if (info.chatId === chatId) seen.push(info); });
  for (let i = 0; i < 200 && seen.length < count; i++) await delay(25);
  await delay(50);
  off();
  return seen;
}

test("the first message of a new chat is answered by the private model that routing chose", async t => {
  const previous = {...state.settings};
  t.after(() => { Object.assign(state.settings,{defaultModel:previous.defaultModel,routing:previous.routing}); });
  const infos: ModelInfo[] = [];
  const local = fixtureProvider("local",async({session}) => {
    assert.ok(session instanceof RunSession);
    infos.push({...session.info});
    const blocked = await session.reviewModelDisclosure({messages:[{role:"user",content:"hi"}]},session.stopSignal);
    session.modelDestinationCheck()();
    if (!blocked) session.textDelta("Answered on this computer");
    return {failure:blocked};
  },{},true);
  state.settings.defaultModel = fixtureProvider("fixture-cloud",async() => ({failure:"The wrong model was used."}),{recommended:true,thinkingLevels:["low"]});
  state.settings.routing = {autoRoutingEnabled:true,preference:"private"};
  const fresh = fixtureChat("private_route_fixture",null);
  const done = results(fresh.id,1);
  assert.ok(sendMessage(uid,fresh.id,{text:"Summarise this"}).ok);
  assert.deepEqual((await done).map(({status,error}) => [status,error]),[["done",undefined]]);
  assert.deepEqual(infos,[{...local,name:"local model"}]);
  assert.deepEqual(state.messages[fresh.id]!.at(-1)?.model,infos[0]);
  assert.equal(modelInfoFor(state.settings.defaultModel).name,"fixture-cloud model");
});

test("a message the running answer did not read gets an answer of its own", async () => {
  const asked: string[] = [];
  let end = () => {};
  const model = fixtureProvider("fixture-steer",async({session,setSteer},mode) => {
    assert.ok(session instanceof RunSession);
    asked.push(mode.content);
    if (asked.length === 1) {
      setSteer(async() => false);
      await new Promise<void>(resolve => { end = resolve; session.onStop(resolve); });
    }
    return {failure:null};
  });
  const start = async (id: string) => {
    asked.length = 0;
    const fresh = fixtureChat(id,model);
    assert.ok(sendMessage(uid,fresh.id,{text:"First"}).ok);
    for (let i = 0; i < 100 && !asked.length; i++) await delay(10);
    await delay(10);
    return fresh.id;
  };

  const queued = await start("late_message_fixture");
  let done = results(queued,3);
  assert.ok(sendMessage(uid,queued,{text:"Second"}).ok);
  assert.ok(sendMessage(uid,queued,{text:"Third"}).ok);
  end();
  assert.deepEqual((await done).map(r => r.status),["done","done","done"]);
  assert.deepEqual(asked,["First","Second","Third"]);
  assert.deepEqual(state.messages[queued]!.filter(m => m.role === "user").map(m => m.text),["First","Second","Third"]);

  const redirected = await start("late_redirect_fixture");
  done = results(redirected,2);
  assert.ok((await redirectRun(uid,redirected,"Use the other column")).ok);
  end();
  await done;
  assert.equal(asked.length,2);
  assert.match(asked[1]!,/Use the other column/);

  const stopped = await start("stopped_message_fixture");
  done = results(stopped,1);
  assert.ok(sendMessage(uid,stopped,{text:"Second"}).ok);
  stopRun(stopped);
  assert.deepEqual((await done).map(r => r.status),["stopped"]);
  assert.deepEqual(asked,["First"]);
});

test("a PDF that is still being read when the answer ends starts the next answer", async t => {
  const asked: string[] = [];
  let end = () => {};
  const model = fixtureProvider("fixture-pdf",async({session,setSteer},mode) => {
    assert.ok(session instanceof RunSession);
    asked.push(mode.content);
    if (asked.length === 1) {
      setSteer(async content => { asked.push("steered " + content); return true; });
      await new Promise<void>(resolve => { end = resolve; session.onStop(resolve); });
    }
    return {failure:null};
  });
  const fresh = fixtureChat("late_pdf_fixture",model);
  assert.ok(sendMessage(uid,fresh.id,{text:"First"}).ok);
  for (let i = 0; i < 100 && !asked.length; i++) await delay(10);
  await delay(10);
  const done = results(fresh.id,2);
  // The first reader never hears back from the vault, until its connection closes after the answer.
  const [vault,connection] = duplexPair();
  _setBrokerClientForTest(new BrokerClient(connection));
  t.after(() => { _setBrokerClientForTest(null); vault.destroy(); });
  const {id} = storeChatFile(state,fresh.id,"report.pdf","application/pdf",Buffer.from("%PDF-1.4\n%%EOF"),"upload");
  const pdf = {id,name:"report.pdf",size:14,mime:"application/pdf"};
  assert.ok(sendMessage(uid,fresh.id,{text:"Read this",attachments:[pdf]}).ok);
  _setBrokerClientForTest(null);
  end();
  await delay(50);
  vault.destroy();
  assert.deepEqual((await done).map(r => r.status),["done","done"]);
  assert.equal(asked.length,2);
  assert.match(asked[1]!,/^Read this[^]*report\.pdf/);
});

test("a chat whose save fails says so and can be used again", async t => {
  t.after(() => { _setWritePrivateHooksForTest(null); setSealingKey(null); });
  setSealingKey(randomBytes(32));
  let answers = 0;
  const model = fixtureProvider("fixture-disk",async({session}) => {
    assert.ok(session instanceof RunSession);
    session.textDelta("Answer " + ++answers);
    return {failure:null};
  });
  for (const [name,unsent,fails] of [
    ["before the turn",1,() => true],
    ["as the turn begins",1,(id:string) => isRunning(id)],
    ["as the turn ends",0,(id:string) => !isRunning(id) && answers > 0],
  ] as const) await t.test(name,async () => {
    answers = 0;
    const fresh = fixtureChat("disk_fixture_" + name.replaceAll(" ","_"),model);
    flush();
    _setWritePrivateHooksForTest({onFileFsync() { if (fails(fresh.id)) throw new Error("simulated disk failure"); }});
    try {
      for (const attempt of [() => sendMessage(uid,fresh.id,{text:"Hello",card:"art_missing"}),() => retry(uid,fresh.id)]) {
        const done = results(fresh.id,1);
        assert.ok(attempt().ok);
        assert.deepEqual((await done).map(r => r.status),["error"]);
      }
    } finally {
      _setWritePrivateHooksForTest(null);
    }
    assert.equal(isRunning(fresh.id),false);
    assert.equal(fresh.running,false);
    const reply = state.messages[fresh.id]!.at(-1);
    assert.deepEqual([reply?.role,reply?.status,reply?.error?.title],["assistant","error","This chat could not be saved"]);
    assert.ok(fresh.privateSources?.includes("search_saved_files"));
    assert.equal(JSON.stringify(state.transcripts[fresh.id]).split("Hello").length - 1,unsent,"The next turn includes a message no model has seen");
    const again = results(fresh.id,1);
    assert.ok(retry(uid,fresh.id).ok);
    assert.deepEqual((await again).map(r => r.status),["done"]);
  });

  await t.test("when its saved records are damaged",async () => {
    const fresh = fixtureChat("damaged_fixture",model);
    (state.disclosureEvidence ??= {})[fresh.id] = JSON.parse('{"results":[],"overflow":false,"incomplete":false}');
    const done = results(fresh.id,1);
    assert.ok(sendMessage(uid,fresh.id,{text:"Hello"}).ok);
    assert.deepEqual((await done).map(r => r.status),["error"]);
    assert.equal(isRunning(fresh.id),false);
    assert.equal(state.messages[fresh.id]!.at(-1)?.status,"error");
    delete state.disclosureEvidence[fresh.id];
  });
});

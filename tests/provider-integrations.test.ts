import "./setup-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCAL_USER as uid, user } from "../server/store/db.ts";
import { createTrigger } from "../server/triggers/store.ts";
import { observeProviderChanges, pollTriggers } from "../server/triggers/evaluator.ts";
import { prepareAndPersistEffect } from "../server/jobs/effects.ts";
import { recoverDelivery } from "../server/jobs/delivery.ts";
import { controlJobOccurrence } from "../server/jobs/reviews.ts";
import { createJobDefinition, createJobOccurrence, getJobDetail } from "../server/jobs/store.ts";
import { recoverJobsOnStartup } from "../server/jobs/runner.ts";

test("account-scoped observations skip history and ambiguous calendars, deduplicate and pause on replacement", async () => {
  const state = user(uid);
  for (const app of ["imap-mail","caldav-calendar"]) {
    const conn = state.connections.find(c => c.app === app)!;
    conn.state = "ready";
    conn.accounts = [{id:app,label:"Fixture",connectedAt:1,status:"active"}];
  }
  const common = { now:100, debounceMs:10, cooldownMs:0, name:"Watch" };
  const mail = createTrigger(uid,{...common, sourceKind:"mail-thread-reply",
    scope:{app:"imap-mail",mailAccountId:"imap-mail",mailThreadId:"<parent@example.test>",connectedAt:1}});
  const cal = createTrigger(uid,{...common, sourceKind:"calendar-event-moved",
    scope:{app:"caldav-calendar",calendarAccountId:"caldav-calendar",calendarEventId:"event1",connectedAt:1}});
  assert.ok(mail.ok && cal.ok);
  const reply = {kind:"mail-thread-reply" as const,app:"imap-mail",accountId:"imap-mail",connectedAt:1,
    target:"<parent@example.test>",receivedAt:150,messageId:"<reply@example.test>"};
  const event = {kind:"calendar-event-moved" as const,app:"caldav-calendar",accountId:"caldav-calendar",
    connectedAt:1,target:"event1",start:"2026-01-01T12:00:00Z"};
  const moved = {...event,start:"2026-01-01T13:00:00Z"};
  observeProviderChanges(uid,[event,{...reply,receivedAt:99},{...reply,connectedAt:2}],200);
  observeProviderChanges(uid,[event,moved],210);
  assert.equal(await pollTriggers(uid,230),0);
  const second = {...reply,messageId:"<second@example.test>"};
  observeProviderChanges(uid,[moved,reply,reply,second],250);
  assert.equal(await pollTriggers(uid,270),2);
  observeProviderChanges(uid,[moved,reply,second],280);
  assert.equal(await pollTriggers(uid,300),0);
  state.connections.find(c => c.app === "imap-mail")!.accounts![0].connectedAt = 2;
  await pollTriggers(uid,310);
  assert.equal(state.triggers?.definitions.find(d => d.id === mail.trigger.id)?.paused,true);
});

test("interrupted submission only resolves from a positive broker acknowledgement and never repeats", async () => {
  const job = createJobDefinition(uid,{origin:"manual",projectId:null,title:"Test",goal:"Mail",trigger:{kind:"manual"}});
  const run = createJobOccurrence(uid,job.jobId,"delivery",{initialState:"running"})!.occurrence;
  const result = prepareAndPersistEffect(uid,{runId:run.runId,stepId:"today-send",operationClass:"non-repeatable",
    accountId:"fixture",targetRef:"team@example.test",payload:"fixture"});
  assert.ok(result.ok);
  recoverJobsOnStartup(uid);
  await recoverDelivery(uid,run.runId,async () => false);
  assert.equal(getJobDetail(uid,run.runId)?.occurrence.state,"uncertain");
  // Other jobs change while the broker answers. The answer still counts.
  const unrelated = () => createJobDefinition(uid,{origin:"manual",projectId:null,title:"Other",goal:"Notes",trigger:{kind:"manual"}});
  await recoverDelivery(uid,run.runId,async (id,key) => { unrelated(); return id === "fixture" && key === result.effect.effectId; });
  const detail = getJobDetail(uid,run.runId)!;
  assert.equal(detail.occurrence.state,"completed");
  assert.equal(detail.effects[0]?.verificationClaim,"submitted-not-delivery");
  assert.equal(createJobOccurrence(uid,job.jobId,"delivery")?.created,false);
});

test("an acknowledgement that arrives after the job was cancelled changes nothing", async () => {
  const job = createJobDefinition(uid,{origin:"manual",projectId:null,title:"Test",goal:"Mail",trigger:{kind:"manual"}});
  const {runId} = createJobOccurrence(uid,job.jobId,"delivery",{initialState:"running"})!.occurrence;
  assert.ok(prepareAndPersistEffect(uid,{runId,stepId:"today-send",operationClass:"non-repeatable",
    accountId:"fixture",targetRef:"team@example.test",payload:"fixture"}).ok);
  recoverJobsOnStartup(uid);
  await recoverDelivery(uid,runId,async () => {
    const {revision:expectedRevision} = getJobDetail(uid,runId)!.occurrence;
    assert.equal(controlJobOccurrence(uid,runId,{action:"cancel",expectedRevision,requestId:"request_cancel"}).status,200);
    return true;
  });
  const {occurrence,effects} = getJobDetail(uid,runId)!;
  assert.deepEqual([occurrence.state,effects[0]?.state],["cancelled","pending"]);
});

test("paired local evaluation uses only synthetic prompts and routes drafts by checked results", async () => {
  const {registerModelProvider} = await import("../server/core/providers.ts");
  const {compareLocalDrafts} = await import("../server/engine/local-comparison.ts");
  const {routeCandidates,selectPermittedRoute} = await import("../server/engine/routing.ts");
  const models = ["first","second"].map(id => ({provider:"local",id,name:id}));
  const inputs:string[] = [];
  registerModelProvider({
    id:"local", localOnly:true, displayName:"Fixture", order:1, allModels:()=>models,
    modelInfo:id=>models.find(m=>m.id===id)!,
    listInfo:async()=>({id:"local",localOnly:true,product:"Fixture",tagline:"",routes:[],name:"Fixture",models,status:"ready"}),
    verify:async()=>({ok:true}),removeKey:async()=>{},runTurn:async()=>({failure:null}),
    completeOnce:async(id,_system,prompt)=>{
      inputs.push(prompt);
      if (id==="first") return "Missing sections";
      return Object.entries(JSON.parse(prompt)).map(([k,v])=>"## "+k+"\n"+v).join("\n");
    },
  });
  const scores = await compareLocalDrafts(uid,new AbortController().signal);
  assert.deepEqual(inputs.slice(0,3),inputs.slice(3));
  assert.deepEqual(scores?.map(s=>s.passed),[0,3]);
  const state = user(uid);
  state.settings.routing = {autoRoutingEnabled:true,preference:"balanced"};
  const fallbackModel = models[0]!;
  const candidates = await routeCandidates(fallbackModel,true);
  assert.equal(candidates.length,2);
  const decision = selectPermittedRoute(state,{model:null},{request:"Write my weekly project update",fallbackModel,candidates});
  assert.equal(decision.selected.id,"second");
});

test("local reviewers receive only the pending draft and discard results after a revision change", async () => {
  const { registerModelProvider } = await import("../server/core/providers.ts");
  const { queuePrivateDraft,runPrivateDraft } = await import("../server/jobs/private-draft.ts");
  const { reviewLocally } = await import("../server/jobs/draft-specialist.ts");
  const state = user(uid);
  const id = "draft_fixture";
  state.chats.push({id,privateSources:[],title:"Update",projectId:null,createdAt:1,updatedAt:1,model:null,pinned:false,
    memoryPaused:false,running:false,waiting:null,preview:""});
  const text = "## Open decisions\nChoose date\n## Highlights\nWork complete\n## Next steps\nPlan meeting";
  state.messages[id] = [{id:"msg_fixture_0002",chatId:id,role:"assistant",createdAt:1,status:"done",text}];
  const occ = queuePrivateDraft(uid,id,"msg_fixture_0002")!;
  runPrivateDraft(uid,occ.runId,occ.leaseGeneration);
  const review = getJobDetail(uid,occ.runId)!.reviews[0]!;
  const model = {provider:"local",id:"fixture",name:"Fixture"};
  let count = 0;
  registerModelProvider({
    id:"local",localOnly:true,displayName:"Fixture",order:1,allModels:()=>[model],modelInfo:()=>model,
    listInfo:async()=>({id:"local",localOnly:true,product:"Fixture",tagline:"",routes:[],name:"Fixture",models:[model],status:"ready"}),
    verify:async()=>({ok:true}),removeKey:async()=>{},runTurn:async()=>({failure:null}),
    completeOnce:async(_id,_system,prompt)=>{
      assert.deepEqual(JSON.parse(prompt),{draft:text});
      if (++count === 3) state.jobs!.occurrences.find(o => o.runId === occ.runId)!.revision++;
      return "Clarify the next step.";
    },
  });
  const check = () => reviewLocally(uid,occ.runId,review.reviewId,new AbortController().signal);
  assert.equal((await check())?.observations.length,2);
  assert.equal(await check(),undefined);
  assert.equal(getJobDetail(uid,occ.runId)?.reviews[0]?.state,"pending");
  assert.equal(getJobDetail(uid,occ.runId)?.effects.length,0);
});

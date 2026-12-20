import "./setup-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostedObservations } from "../server/connectors/composio/watch-observations.ts";
import { user, LOCAL_USER as uid } from "../server/store/db.ts";
import { createTrigger } from "../server/triggers/store.ts";
import { observeProviderChanges, pollTriggers } from "../server/triggers/evaluator.ts";

const connections = user(uid).connections;
const ids = { gmail:"ca_gmail_primary", outlook:"ca_outlook_primary", "google-calendar":"ca_calendar_primary" };
for (const [app,composioId] of Object.entries(ids)) {
  const conn = connections.find(c => c.app === app)!;
  conn.state = "ready";
  conn.accounts = [{id:app,composioId,label:"Test",connectedAt:10,status:"active"}];
}
const date = "2026-01-12T12:00:00Z";
const now = Date.parse(date);
const event = { id:"event1",start:{ dateTime:date } };
const google = { slug:"GOOGLECALENDAR_EVENTS_LIST",account:ids["google-calendar"],args:{calendarId:"primary"} };

test("Google calendar IDs are calendar-scoped and equivalent dates do not cause false moves", () => {
  const original = hostedObservations(connections,google,{items:[event]});
  assert.equal(original[0]?.target,"event1");
  const same = {...event,start:{dateTime:"2026-01-12T14:00:00+02:00"}};
  const all = hostedObservations(connections,{...google,slug:"GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS"},{
    calendars:[{id:"work",primary:true,items:[same]},{id:"other",events:[event]}],
  });
  assert.deepEqual(all[0],original[0]);
  assert.equal(all[1]?.target,"other::event1");
  assert.deepEqual(hostedObservations(connections,google,{items:[
    {...event,status:"cancelled"},{...event,recurringEventId:"series"},{...event,recurrence:["RRULE:FREQ=DAILY"]},
    {...event,start:{dateTime:"2026-01-12T12:00:00"}},{summary:JSON.stringify(event)},
  ]}),[]);
  assert.deepEqual(hostedObservations(connections,{...google,account:ids.gmail},{items:[event]}),[]);
});

test("Outlook calendar and inbox watches on one account have independent baselines and matches", async () => {
  const scope = {app:"outlook",connectedAt:10};
  const opts = {name:"Watch",now:now-1000,debounceMs:10,cooldownMs:0};
  const cal = createTrigger(uid,{...opts,sourceKind:"calendar-event-moved",
    scope:{...scope,calendarAccountId:"outlook",calendarEventId:"event1"}});
  const mail = createTrigger(uid,{...opts,sourceKind:"mail-thread-reply",
    scope:{...scope,mailAccountId:"outlook",mailThreadId:"conversationA"}});
  assert.ok(cal.ok && mail.ok);
  const list = {slug:"OUTLOOK_LIST_EVENTS",account:ids.outlook,args:{}};
  const inbox = {slug:"OUTLOOK_LIST_MAIL_FOLDER_MESSAGES",account:ids.outlook,args:{mail_folder_id:"inbox"}};
  const message = {id:"msg_fixture_0001",conversationId:"conversationA",receivedDateTime:date,isDraft:false};
  const events = (hour:string) => hostedObservations(connections,list,{value:[
    {id:"event1",type:"singleInstance",start:{dateTime:"2026-01-12T"+hour+":00:00.0000000",timeZone:"UTC"}},
    {...event,type:"occurrence",seriesMasterId:"series"},
  ]});
  assert.equal(events("12").length,1);
  observeProviderChanges(uid,events("12"),now);
  assert.equal(await pollTriggers(uid,now+20),0);
  const incoming = hostedObservations(connections,inbox,{value:[message]});
  assert.equal(incoming.length,1);
  observeProviderChanges(uid,[...events("13"),...incoming],now+30);
  assert.equal(await pollTriggers(uid,now+50),2);
  observeProviderChanges(uid,[...events("13"),...incoming],now+60);
  assert.equal(await pollTriggers(uid,now+80),0);
  observeProviderChanges(uid, events("14"), now+100);
  connections.find(c => c.app === "outlook")!.accounts![0]!.readRevision = 1;
  assert.equal(await pollTriggers(uid,now+120),0);
  assert.equal(user(uid).triggers?.definitions.find(d => d.id === cal.trigger.id)?.paused,true);
  for (const args of [{mail_folder_id:"sentitems"},{mail_folder_id:"inbox",user_id:"other@example.test"}]) {
    assert.deepEqual(hostedObservations(connections,{...inbox,args},{value:[message]}),[]);
  }
});

test("Gmail accepts incoming thread metadata but skips sent, draft, sparse and unbound results", () => {
  const call = {slug:"GMAIL_FETCH_EMAILS",account:ids.gmail,args:{}};
  const row = {id:"msg_fixture_0002",threadId:"threadA",internalDate:String(now),labelIds:["INBOX"]};
  const messages = [row,{...row,labelIds:["INBOX","SENT"]},{...row,labelIds:["DRAFT"]},
    {...row,internalDate:undefined},{...row,labelIds:undefined},{snippet:JSON.stringify(row)}];
  assert.equal(hostedObservations(connections,call,{messages}).length,1);
  assert.deepEqual(hostedObservations(connections,{...call,account:undefined},{messages}),[]);
  assert.deepEqual(hostedObservations(connections,{...call,slug:"GMAIL_SEND_EMAIL"},{messages}),[]);
});

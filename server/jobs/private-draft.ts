import { weeklyDraft, weeklySections } from "../../shared/weekly-draft.ts";
import { validateDraftSections } from "../engine/validators.ts";
import { checkedDraftDigest } from "../learning/store.ts";
import { user } from "../store/db.ts";
import { createJobReview, digestReviewContent } from "./reviews.ts";
import { createJobDefinition, createJobOccurrence, getJobDetail, updateJobOccurrence } from "./store.ts";

const stepId = "weekly-private-review";
const destination = "Private draft in Today";

export function queuePrivateDraft(userId: string, chatId: string, messageId: string) {
  const state = user(userId);
  const chat = state.chats.find(c => c.id === chatId);
  if (!chat || chat.running || chat.temporary || chat.externalOrigin || chat.scheduledTaskId || chat.todayRunId) return;
  const text = weeklyDraft(state.messages[chatId]?.find(m => m.id === messageId));
  const digest = checkedDraftDigest(state, chatId, messageId);
  if (!text || text.length > 16000 || !digest) return;
  const jobId = "private_" + digest;
  if (!state.jobs?.definitions.some(d => d.jobId === jobId)) {
    createJobDefinition(userId, {jobId, origin:"chat", sourceRefId:messageId, projectId:chat.projectId,
      title:"Weekly project update", goal:"Review a private draft", trigger:{kind:"manual"}});
  }
  const now = Date.now();
  return createJobOccurrence(userId,jobId,digest,{sourceChatId:chatId,checkpoint:{
    schemaVersion:1, revision:1, savedAt:now, plan:[{stepId,kind:"local-pure",title:"Review draft"}],
    validatedArtifacts:[{id:messageId,label:"Weekly draft",digest,verifiedAt:now,verificationClaim:"verified-local",preview:text}],
    completedStepIds:[],nextEligibleSteps:[stepId],
  }})?.occurrence;
}

// The only operation supported by this executor is accepting a private copy in Today.
export function runPrivateDraft(userId:string,runId:string,leaseGeneration:number) {
  const detail = getJobDetail(userId,runId);
  if (!detail) return;
  const {occurrence:occ,definition:def,checkpoint:cp,reviews} = detail;
  if (occ.leaseGeneration !== leaseGeneration || occ.state !== "queued" || occ.quarantined ||
    !def.enabled || def.quarantined || def.origin !== "chat" || cp?.plan[0]?.stepId !== stepId) return;
  const artifact = cp.validatedArtifacts[0];
  const state = user(userId);
  const chat = state.chats.find(c => c.id === occ.sourceChatId);
  const last = reviews.at(-1);
  const block = () => updateJobOccurrence(userId,runId,{leaseGeneration},() =>
    ({nextState:"blocked",actorClass:"worker",reasonCode:"draft-review-required"}));
  if (!chat || chat.temporary || chat.externalOrigin || chat.projectId !== def.projectId ||
    !artifact?.preview || artifact.digest !== checkedDraftDigest(state,chat.id,def.sourceRefId)) {
    block();
    return;
  }
  if (!last || last.state === "declined") {
    createJobReview(userId,{runId,stepId,kind:"approval",title:"Review weekly draft",summary:"Keep this version in Today. Nothing will be sent.",
      operationClass:"local-pure",destination,payloadPreview:artifact.preview});
    return;
  }
  const op = last.proposedOperation;
  if (last.state !== "approved" || last.expiresAt <= Date.now() || op.destination !== destination ||
    op.operationClass !== "local-pure" || last.stepId !== stepId ||
    digestReviewContent(op.payloadPreview,destination) !== op.contentDigest ||
    !validateDraftSections(op.payloadPreview,weeklySections).ok) {
    block();
    return;
  }
  const claim = updateJobOccurrence(userId,runId,{leaseGeneration,revision:occ.revision},() =>
    ({nextState:"running",actorClass:"worker",reasonCode:"draft-approved"}));
  if (!claim.ok) return;
  updateJobOccurrence(userId,runId,{leaseGeneration,revision:claim.occurrence.revision},(current,jobs,now) => {
    jobs.checkpoints[runId] = {...cp, revision:current.revision+1,savedAt:now, completedStepIds:[stepId],nextEligibleSteps:[],
      validatedArtifacts:[{...artifact,preview:op.payloadPreview,digest:op.contentDigest,verifiedAt:now}]};
    current.summary = "Private draft reviewed";
    return {nextState:"completed",actorClass:"worker",reasonCode:"verified-local"};
  });
}

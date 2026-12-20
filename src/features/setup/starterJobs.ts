import type { SetupStarterJobId } from "@shared/types";

export interface StarterJobOption {
  id: SetupStarterJobId;
  label: string;
  description: string;
  sampleAvailable: boolean;
}

export const STARTER_JOBS: readonly StarterJobOption[] = [
  {
    id: "catch-up-email",
    label: "Catch up on email",
    description: "Summarize unread threads and draft private replies for review.",
    sampleAvailable: true,
  },
  {
    id: "prepare-meeting",
    label: "Prepare for a meeting",
    description: "Gather calendar details, notes, and open questions ahead of time.",
    sampleAvailable: true,
  },
  {
    id: "organize-notes",
    label: "Organize my notes",
    description: "Search, structure, and track local Markdown notes privately.",
    sampleAvailable: true,
  },
  {
    id: "work-document",
    label: "Work with a document",
    description: "Draft reports, spreadsheets, slides, or inspect PDF forms locally.",
    sampleAvailable: true,
  },
  {
    id: "automate-recurring",
    label: "Automate a recurring job",
    description: "Schedule checks or note-change summaries inside Today.",
    sampleAvailable: true,
  },
  {
    id: "explore-privately",
    label: "Explore privately",
    description: "Start with zero external accounts connected; try sample data first.",
    sampleAvailable: true,
  },
];

const starters: Record<SetupStarterJobId, [string,string]> = {
  "catch-up-email":["Help me choose a mailbox, then summarize unread threads. Do not send replies.","Summarize these two messages. One asks for a Wednesday budget review, the other confirms Friday delivery."],
  "prepare-meeting":["Ask which meeting to prepare, then draft an agenda for my review.","Draft a 20-minute agenda for a team choosing between an April and May release."],
  "organize-notes":["Help organize my notes. Ask which folder first and preview changes.","Group these notes by topic. Review mockups, fix search, select colors, test filtering."],
  "work-document":["Help me summarize a document. Ask me to attach it first.","Draft a weekly update using Markdown headings Open decisions, Highlights, Next steps in that order. Choose a release date, testing finished, plan a demo."],
  "automate-recurring":["Help me plan a weekly task. Ask about sources and timing before making changes.","Design a weekly Friday checklist for reviewing project milestones. Do not schedule it."],
  "explore-privately":["Explain how to choose a local model for offline work.","Turn this list into a two-day plan. Read a chapter, take notes, summarize."],
};

export function starterPrompt(id:SetupStarterJobId, sample:boolean) {
  return sample ? "Use only the following fictional data. Do not use tools or connected accounts. " + starters[id][1] : starters[id][0];
}

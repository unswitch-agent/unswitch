// The person's own Yes for what voice changes in an account. Voice mode shows exactly what is about to happen, a voice on this
// computer asks about it, and one word or a button answers. The assistant never sees the question and can't answer it.
import { useEffect, useRef, useState } from "react";
import type { Outcome, ScreenQuestion } from "@/lib/screenParts";
import { useApp } from "@/lib/store";

let asked = 0;

/** Asks, and carries it out on a Yes. Only one question is open at a time, and an approval comes first. */
export function askPerson({ fields, ...question }: Omit<ScreenQuestion, "id">): Outcome {
  const { screenQuestion, featureReview, voiceFor, set } = useApp.getState();
  if (screenQuestion || featureReview || voiceFor === null) return "failed";
  set({ screenQuestion: { ...question, id: `screen-${++asked}`, fields: fields.filter(({ value }) => value) } });
  return "asked";
}

/** Closes the question, and does what it asked about on a Yes. It says what became of it. */
export async function answerPerson(id: string, yes: boolean): Promise<string | undefined> {
  const { screenQuestion, set } = useApp.getState();
  if (screenQuestion?.id !== id) return undefined;
  set({ screenQuestion: undefined });
  return yes ? screenQuestion.run() : undefined;
}

/** Takes the question away when what it was about is gone. */
export function dropQuestion() {
  if (useApp.getState().screenQuestion) useApp.getState().set({ screenQuestion: undefined });
}

/** For a form that asks about what is in it. The question goes when the form does. */
export function useFormQuestion(ask: () => unknown, atOnce = false): { askNext: () => void } {
  // A question has to be about the form as it is after the change.
  const [asking, setAsking] = useState(atOnce);
  const latest = useRef(ask);
  latest.current = ask;
  useEffect(() => { if (asking) { setAsking(false); latest.current(); } }, [asking]);
  useEffect(() => dropQuestion, []);
  return { askNext: () => setAsking(true) };
}

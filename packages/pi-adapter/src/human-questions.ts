export type PiHumanQuestionDecision = { kind: "answer"; text: string } | { kind: "dismiss" };
export type PiHumanQuestionOutcome = "answered" | "dismissed" | "expired" | "cancelled" | "unknown";

export interface PiHumanQuestion {
  toolCallId: string;
  question: string;
  timeoutMs: number;
  respond(decision: PiHumanQuestionDecision): boolean;
  completion: Promise<PiHumanQuestionOutcome>;
}


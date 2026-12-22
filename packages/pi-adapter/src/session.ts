import type { RewindFileEvidence } from '../../contracts/chat-rewind.js';
import type { ChatImage } from "../../contracts/chat-image.js";
import type { PiActivity } from "../../contracts/index.js";
import type {PiExecutionStatus} from '../../contracts/activity-display.js';
import type { PiSessionOptions } from "./index.js";
import type { WorkerConfigureResult } from "./worker-protocol.js";

export type PiTurnResult = { status: "succeeded" | "failed" | "cancelled"; error?: string; rewind?: RewindFileEvidence };
export type PiInFlightKind = "steer" | "follow_up";
export type PiInFlightResult = "delivered" | "not_delivered" | "rejected" | "unknown";
export type PiSessionConfiguration = { readonly model: string; readonly thinking: string };
export type PiCompactResult = "succeeded" | "not_needed" | "cancelled" | "failed" | "unknown";

export interface PiSession {
  readonly appliedConfiguration?: PiSessionConfiguration;
  configureLive?(revision: number, configuration: PiSessionConfiguration): Promise<WorkerConfigureResult>;
  rebindLive?(options: PiSessionOptions): Promise<PiSession>;
  prompt(message: string, onText: (delta: string) => void, onActivity?: (activity: PiActivity) => void, turnId?: string,
    diagnostics?: PiSessionOptions["diagnostics"], image?: ChatImage, markImages?: readonly ChatImage[], onAssistantStart?: () => void,
    onExecution?: (status:PiExecutionStatus)=>void): Promise<PiTurnResult>;
  canSendInFlight?(): boolean;
  sendInFlight?(kind: PiInFlightKind, message: string): Promise<PiInFlightResult>;
  compact?(onExecution?:(status:PiExecutionStatus)=>void): Promise<PiCompactResult>;
  abort(): Promise<void>;
  close(): Promise<void>;
}

/** The transport could not confirm exit, so the transcript must not acquire another writer. */
export class PiWorkerRetirementError extends Error {
  override readonly name = 'PiWorkerRetirementError';
  constructor(cause?: unknown) { super('Не удалось подтвердить остановку SDK-worker Pi.', {cause}); }
}

export class PiWorkerUnresponsiveError extends Error {
  override readonly name='PiWorkerUnresponsiveError';
  constructor(){super('SDK-worker did not respond to consecutive health checks.');}
}

type RecordObject = Record<string, unknown>;

export function isRecord(value: unknown): value is RecordObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


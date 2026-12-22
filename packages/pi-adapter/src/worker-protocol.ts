import type { RewindFileEvidence } from '../../contracts/chat-rewind.js';
import type { ChatImage } from "../../contracts/chat-image.js";
import type { PiActivity } from "../../contracts/index.js";
import type {PiExecutionPhase,PiRetryStatus} from '../../contracts/activity-display.js';
import type { ProjectInspectionOptions } from "./ask-project-inspection.js";

// Протокол управления worker'ом: JSONL по stdio, один объект на строку.
// Версия входит в handshake `open`, чтобы несовместимая сборка отклонялась явно.
export const WORKER_PROTOCOL_VERSION = 1;
// Входная строка включает до 384 КиБ из буфера и 4 × 128 КиБ разметки в base64 плюс текст.
export const MAX_WORKER_INPUT_LINE = 2 * 1024 * 1024;

export interface WorkerOpenOptions {
  version: number;
  cwd: string;
  agentDir: string;
  sessionDir: string;
  sessionFile?: string;
  tools: readonly string[];
  extensionPaths: readonly string[];
  skills: readonly string[];
  instructions: string;
  model?: string;
  thinking?: string;
  privateEnv?: Record<string, string>;
  ephemeral?: boolean;
  expectedSkills?: readonly string[];
  /** Presence requires replacing stock readers with the bounded SDK implementations. */
  inspection?: ProjectInspectionOptions;
}

// Тело команды отдельно от идентификатора: идентификатор присваивает клиент.
export type WorkerCommandBody =
  | { type: "open_catalog"; version: number }
  | { type: "open"; options: WorkerOpenOptions }
  | { type: "rebind"; options: WorkerOpenOptions }
  | { type: "fork"; sourceFile: string; targetDir: string }
  | { type: "rewind"; sourceFile: string; targetDir: string; turnId: string }
  | { type: "prompt"; message: string; turnId?: string; diagnostics?:readonly import("../../contracts/insights.js").ErrorCode[];
      image?: ChatImage; markImages?: readonly ChatImage[] }
  | { type: "steer"; message: string }
  | { type: "follow_up"; message: string }
  | { type: "abort" }
  | { type: "compact" }
  | { type: "configure"; revision: number; config: WorkerConfiguration }
  | { type: "workflow_response"; requestId:string; result:string }
  | { type: "ui_response"; requestId: string; status: WorkerUiStatus; value?: string; expectResponse?: boolean }
  | { type: "get_state" }
  | { type: "verify_capabilities"; projectTools: readonly string[]; skills: readonly string[] }
  | { type: "get_available_models" }
  | { type: "close" };

export type WorkerCommand = WorkerCommandBody & { id: string };

// Изменяемая конфигурация сессии. Порядок применения задаёт worker:
// модель, затем уровень мышления, затем набор инструментов.
export interface WorkerConfiguration {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  activeTools?: readonly string[];
}

export type WorkerUiStatus = "resolved" | "dismissed" | "cancelled";

// Поздний ответ на закрытый вопрос — нормальная гонка, а не ошибка клиента.
export type WorkerUiDisposition = "accepted" | "already_resolved" | "unknown_request";

// Три исхода применения: частичное изменение нельзя выдавать за отказ.
export type WorkerConfigureOutcome = "applied" | "rejected" | "partial";

export type WorkerEvent =
  | { type: "assistant_start" }
  | { type: "execution"; progress:WorkerProgress }
  | { type: "text"; delta: string }
  | { type: "input_state"; ready: boolean }
  | { type: "input_outcome"; id: string; outcome: "delivered" | "not_delivered" | "unknown" }
  | { type: "human_tool"; phase: "start" | "end"; callId: string; question?: string; choices?: string[]; outcome?: string; isError?: boolean }
  | { type: "workflow_request"; requestId:string; name:string; callId:string; args:unknown }
  | { type: "ui_request"; requestId: string; method: string; payload: Record<string, unknown>; expectsResponse: boolean }
  | { type: "ui_closed"; requestId: string; status: WorkerUiStatus }
  | { type: "activity"; activity: PiActivity }
  | { type: "settled"; aborted: boolean };

export interface WorkerProgress {
  id:string;
  revision:number;
  phase:PiExecutionPhase;
  retry?:PiRetryStatus;
}

export type WorkerResponse =
  | { type: "response"; id: string; ok: true; data?: unknown }
  | { type: "response"; id: string; ok: false; error: string };

// Форма повторяет состояние RPC Pi, чтобы существующие проверки адаптера
// читали одно и то же поле независимо от транспорта.
export interface WorkerState {
  /** Reported only after verifying the registered SDK implementations. */
  projectInspection?: "bounded";
  model?: { provider: string; id: string; name?: string };
  thinkingLevel?: string;
  isStreaming: boolean;
  isCompacting: boolean;
  execution?:WorkerProgress;
  sessionId: string;
  sessionFile?: string;
  pendingMessageCount: number;
  tools: readonly string[];
}

export interface WorkerModel {
  thinkingLevels?: string[];
  contextWindow?:number;
  vision?:boolean;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
}

// Проверка загрузки ресурсов: в SDK команды расширений и скиллов не опрашиваются
// как в RPC, поэтому worker подтверждает фактические инструменты и скиллы.
export interface WorkerCapabilities {
  ready: boolean;
  missingTools: readonly string[];
  missingSkills: readonly string[];
}

export interface WorkerTurnResult {
  rewind?: { turnId: string; files: RewindFileEvidence };
  status: "succeeded" | "failed" | "aborted" | "unknown";
  error?: string;
}

// Возможности объявляются при открытии: без моста UI инструменты, которым он нужен,
// не должны объявляться модели.
export interface WorkerCapabilitiesHandshake {
  imagePrompt?: true;
  markImages?: true;
  protocolVersion: number;
  commands: readonly string[];
  ui: { bridge: boolean; methods: readonly string[] };
}

export type WorkerConfigureReason = "confirmed" | "preflight_rejected" | "residual_capability" |
  "setter_uncertain" | "confirmation_mismatch" | "retirement_required";

export interface WorkerConfigureResult {
  revision: number;
  outcome: WorkerConfigureOutcome;
  /** SDK-worker capability negotiation uses the local bound protocol, never provider metadata. */
  reason?: WorkerConfigureReason;
  deniedTools?: readonly string[];
  missingTools?: readonly string[];
  residualTools?: readonly string[];
  state: WorkerState;
  requestedTools?: readonly string[];
  activeTools: readonly string[];
  // Pi молча отбрасывает инструмент вне допуска; расхождение должно быть видно Core.
  mismatchedTools: readonly string[];
}

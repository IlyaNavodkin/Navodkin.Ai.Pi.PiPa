import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TurnEvent, TurnStatus } from '../contracts';
import {
  ASK_HUMAN_CAPABILITY, isHumanChoices, isHumanQuestionText, isHumanQuestionsRequest, MAX_HUMAN_QUESTION_WAIT_MS, MAX_HUMAN_TOOL_CALL_ID_LENGTH,
  type HumanQuestion, type HumanQuestionDecision, type HumanQuestionsRequest, type HumanQuestionsResult,
} from '../contracts/human-questions';
import type { PiHumanQuestion } from '../pi-adapter/src';
import { RequestError } from './request-error';

type ListRequest = Extract<HumanQuestionsRequest, { type: 'human.questions.list' }>;
type DecisionRequest = Extract<HumanQuestionsRequest, { type: 'human.question.decide' }>;
type ContinuationRequest = Extract<HumanQuestionsRequest, { type: 'human.question.continue' }>;
type QuestionList = Extract<HumanQuestionsResult, { kind: 'human_questions' }>;
type TerminalStatus = Exclude<HumanQuestion['status'], 'pending' | 'delivering'>;
type Outcome = 'answered' | 'dismissed' | 'expired' | 'cancelled' | 'unknown';
type QuestionRow = Omit<HumanQuestion, 'decision' | 'createdAt' | 'expiresAt' | 'canContinue' | 'continuation'> & {
  createdAt: number;
  expiresAt: number;
  choicesJson: string | null;
  decisionKind: HumanQuestionDecision['kind'] | null;
  answer: string | null;
  decisionRequestId: string | null;
  decisionVersion: number | null;
  workflowRunId: string | null;
  turnStatus: TurnStatus | null;
  continuedConversationId: string | null;
  continuedTurnId: string | null;
};
const MAX_LISTED_QUESTIONS = 100;
const DELIVERY_EVIDENCE_TIMEOUT_MS = 10_000;
const COLUMNS = `id, project_id AS projectId, conversation_id AS conversationId, turn_id AS turnId, question, choices AS choicesJson, version, status,
  created_at AS createdAt, expires_at AS expiresAt, decision_kind AS decisionKind, answer,
  decision_request_id AS decisionRequestId, decision_version AS decisionVersion,
  (SELECT managed_workflow_run_id FROM conversations WHERE id = human_questions.conversation_id) AS workflowRunId,
  (SELECT status FROM turns WHERE id = human_questions.turn_id AND conversation_id = human_questions.conversation_id) AS turnStatus,
  (SELECT conversation_id FROM human_question_continuations WHERE question_id = human_questions.id) AS continuedConversationId,
  (SELECT turn_id FROM human_question_continuations WHERE question_id = human_questions.id) AS continuedTurnId`;

export const HUMAN_QUESTION_CONTINUATION_SCHEMA_VERSION = 21;

export function migrateHumanQuestionContinuations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE human_question_continuations (
      question_id TEXT PRIMARY KEY NOT NULL REFERENCES human_questions(id),
      conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
      turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64)
    );
    PRAGMA user_version = ${HUMAN_QUESTION_CONTINUATION_SCHEMA_VERSION};
  `);
}

export function migrateHumanQuestions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE human_questions (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      turn_id TEXT NOT NULL REFERENCES turns(id),
      tool_call_id TEXT NOT NULL,
      question TEXT NOT NULL CHECK (length(question) BETWEEN 1 AND 800),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
      status TEXT NOT NULL CHECK (status IN ('pending','delivering','answered','cancelled','expired','unknown')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
      decision_kind TEXT CHECK (decision_kind IN ('answer','cancel')),
      answer TEXT CHECK (answer IS NULL OR length(answer) BETWEEN 1 AND 2048),
      decision_request_id TEXT,
      decision_version INTEGER CHECK (decision_version IS NULL OR decision_version > 0),
      CHECK ((decision_request_id IS NULL) = (decision_kind IS NULL)),
      CHECK ((decision_request_id IS NULL) = (decision_version IS NULL)),
      CHECK (coalesce(decision_kind = 'answer', 0) = (answer IS NOT NULL)),
      CHECK (status <> 'pending' OR decision_kind IS NULL),
      CHECK (status <> 'delivering' OR decision_kind IS NOT NULL),
      CHECK (status <> 'answered' OR (decision_kind IS NOT NULL AND decision_kind = 'answer')),
      UNIQUE (turn_id, tool_call_id),
      UNIQUE (conversation_id, decision_request_id)
    );
    CREATE UNIQUE INDEX human_questions_one_open_turn ON human_questions(turn_id) WHERE status IN ('pending','delivering');
    CREATE INDEX human_questions_project_created ON human_questions(project_id, created_at);
    CREATE INDEX human_questions_conversation_created ON human_questions(conversation_id, created_at);
    PRAGMA user_version = 16;
  `);
}

function project(row: QuestionRow): HumanQuestion {
  const { choicesJson, decisionKind, answer, decisionRequestId: _requestId, decisionVersion: _version, createdAt, expiresAt,
    workflowRunId, turnStatus, continuedConversationId, continuedTurnId, ...fields } = row;
  const decision = decisionKind === 'answer' && answer !== null ? { kind: 'answer' as const, text: answer }
    : decisionKind === 'cancel' ? { kind: 'cancel' as const } : undefined;
  const continuation = continuedConversationId && continuedTurnId ? { conversationId: continuedConversationId, turnId: continuedTurnId } : undefined;
  const canContinue = !workflowRunId && !continuation && turnStatus === 'interrupted' && decisionKind !== 'cancel' &&
    (row.status === 'expired' || row.status === 'unknown');
  const choices: unknown = choicesJson && JSON.parse(choicesJson);
  return { ...fields, ...(isHumanChoices(choices) ? { choices } : {}), createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    ...(decision ? { decision } : {}), ...(continuation ? { continuation } : {}), ...(canContinue ? { canContinue: true as const } : {}) };
}

export class HumanQuestions {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(operation: () => T) => T) {}

  register(scope: { projectId: string; conversationId: string; turnId: string }, toolCallId: string, text: string, timeoutMs: number, choices?: string[]):
    HumanQuestion | undefined {
    if ((choices !== undefined && !isHumanChoices(choices)) || !isHumanQuestionText(text) || typeof toolCallId !== 'string' || !toolCallId || toolCallId.length > MAX_HUMAN_TOOL_CALL_ID_LENGTH ||
        toolCallId.includes('\0') || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_HUMAN_QUESTION_WAIT_MS) return;
    const now = Date.now();
    const id = randomUUID();
    const written = this.db.prepare(`INSERT INTO human_questions (id, project_id, conversation_id, turn_id, tool_call_id, question, status,
      created_at, expires_at, choices)
      SELECT ?, c.project_id, c.id, t.id, ?, ?, 'pending', ?, ?, ?
      FROM turns t JOIN conversations c ON c.id = t.conversation_id LEFT JOIN agent_revisions agent ON agent.id = c.agent_revision_id
      WHERE t.id = ? AND c.id = ? AND c.project_id = ? AND c.runtime_fence IS NULL
        AND t.status = 'running' AND t.dispatched = 1 AND t.operation IS NULL AND t.input_mode IS NULL
        AND NOT EXISTS (SELECT 1 FROM subagent_runs WHERE child_conversation_id = c.id)
        AND ((? AND c.agent_revision_id IS NULL AND c.managed_workflow_run_id IS NULL) OR EXISTS (SELECT 1 FROM json_each(agent.settings, '$.piTools') tool WHERE tool.value = ?))
      ON CONFLICT DO NOTHING`).run(id, toolCallId, text, now, now + timeoutMs, choices ? JSON.stringify(choices) : null, scope.turnId, scope.conversationId, scope.projectId,
        process.platform === 'win32' ? 1 : 0, ASK_HUMAN_CAPABILITY);
    if (written.changes === 1) return this.get(id);
  }

  list({ projectId, conversationId }: Pick<ListRequest, 'projectId' | 'conversationId'>): QuestionList {
    const where: string[] = [];
    const parameters: string[] = [];
    if (projectId !== undefined) { where.push('project_id = ?'); parameters.push(projectId); }
    if (conversationId !== undefined) { where.push('conversation_id = ?'); parameters.push(conversationId); }
    const scope = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const rows = this.db.prepare('SELECT ' + COLUMNS + ' FROM human_questions' + scope +
      " ORDER BY status IN ('pending','delivering') DESC, rowid DESC LIMIT ?")
      .all(...parameters, MAX_LISTED_QUESTIONS + 1) as unknown as QuestionRow[];
    return { kind: 'human_questions', questions: rows.slice(0, MAX_LISTED_QUESTIONS).map(project), truncated: rows.length > MAX_LISTED_QUESTIONS };
  }

  decide(request: DecisionRequest, canDeliver: (question: HumanQuestion) => boolean): { question: HumanQuestion; dispatch: boolean } {
    if (!isHumanQuestionsRequest(request)) throw new RequestError('Некорректное решение по вопросу Pi.');
    const { questionId, conversationId, requestId, decision, expectedVersion } = request;
    return this.transaction(() => {
      const current = this.find(questionId);
      if (!current || current.conversationId !== conversationId) throw new RequestError('Вопрос Pi не найден в этом чате.');
      const answer = decision.kind === 'answer' ? decision.text : null;
      if (current.decisionRequestId === requestId) {
        if (current.decisionVersion !== expectedVersion || current.decisionKind !== decision.kind || current.answer !== answer) {
          throw new RequestError('Конфликт requestId решения по вопросу Pi.');
        }
        return { question: project(current), dispatch: false };
      }
      if (current.status !== 'pending' || current.version !== expectedVersion) {
        throw new RequestError('Вопрос Pi изменился. Обновите список вопросов.');
      }
      if (this.db.prepare('SELECT 1 FROM human_questions WHERE conversation_id = ? AND decision_request_id = ?').get(conversationId, requestId)) {
        throw new RequestError('Конфликт requestId решения по вопросу Pi.');
      }
      if (current.expiresAt <= Date.now() || !canDeliver(project(current))) {
        return { question: this.finish(questionId, 'expired'), dispatch: false };
      }
      this.db.prepare(`UPDATE human_questions SET status = 'delivering', version = version + 1,
        decision_kind = ?, answer = ?, decision_request_id = ?, decision_version = ? WHERE id = ?`)
        .run(decision.kind, answer, requestId, expectedVersion, questionId);
      return { question: this.get(questionId), dispatch: true };
    });
  }

  continueFrom(request: ContinuationRequest, start: (question: HumanQuestion, answer: string) => TurnEvent):
    { question: HumanQuestion; event?: TurnEvent } {
    if (!isHumanQuestionsRequest(request)) throw new RequestError('Некорректное продолжение вопроса Pi.');
    const { questionId, conversationId, requestId, answer: submittedAnswer, expectedVersion } = request;
    const payloadHash = createHash('sha256').update(JSON.stringify([expectedVersion, submittedAnswer])).digest('hex');
    return this.transaction(() => {
      const current = this.find(questionId);
      if (!current || current.conversationId !== conversationId) throw new RequestError('Вопрос Pi не найден в этом чате.');
      const question = project(current);
      const receipt = this.db.prepare('SELECT request_id, payload_hash FROM human_question_continuations WHERE question_id = ?').get(questionId);
      if (receipt) {
        if (receipt.request_id !== requestId) throw new RequestError('Вопрос Pi уже продолжен в другом чате.');
        if (receipt.payload_hash !== payloadHash) throw new RequestError('Конфликт requestId продолжения вопроса Pi.');
        return { question };
      }
      if (current.version !== expectedVersion) throw new RequestError('Вопрос Pi изменился. Обновите список вопросов.');
      if (!question.canContinue) throw new RequestError('Для этого вопроса Pi продолжение недоступно.');
      const saved = question.decision?.kind === 'answer' ? question.decision.text : undefined;
      if (saved !== undefined && submittedAnswer !== undefined) throw new RequestError('Продолжение использует уже сохранённый ответ.');
      const answer = saved ?? submittedAnswer;
      if (answer === undefined) throw new RequestError('Введите ответ для нового чата.');

      const event = start(question, answer);
      this.db.prepare(`INSERT INTO human_question_continuations (question_id, conversation_id, turn_id, request_id, payload_hash)
        VALUES (?, ?, ?, ?, ?)`).run(questionId, event.turn.conversationId, event.turn.id, requestId, payloadHash);
      return { question: this.get(questionId), event };
    });
  }

  finish(questionId: string, outcome: Outcome): HumanQuestion {
    const current = this.find(questionId);
    if (!current) throw new RequestError('Вопрос Pi не найден.');
    let status: TerminalStatus;
    if (current.status === 'pending') {
      status = outcome === 'cancelled' ? 'cancelled'
        : outcome === 'answered' || outcome === 'dismissed' ? 'unknown' : 'expired';
    } else if (current.status === 'delivering') {
      status = outcome === 'answered' && current.decisionKind === 'answer' ? 'answered'
        : outcome === 'dismissed' && current.decisionKind === 'cancel' ? 'cancelled'
        : outcome === 'expired' ? 'expired' : 'unknown';
    } else return project(current);
    this.db.prepare("UPDATE human_questions SET status = ?, version = version + 1 WHERE id = ? AND status IN ('pending','delivering')")
      .run(status, questionId);
    return this.get(questionId);
  }

  recover(): void {
    this.db.exec(`UPDATE human_questions SET status = CASE status WHEN 'pending' THEN 'expired' ELSE 'unknown' END,
      version = version + 1 WHERE status IN ('pending','delivering')`);
  }

  get(id: string): HumanQuestion {
    const row = this.find(id);
    if (!row) throw new RequestError('Вопрос Pi не найден.');
    return project(row);
  }

  private find(id: string): QuestionRow | undefined {
    return this.db.prepare('SELECT ' + COLUMNS + ' FROM human_questions WHERE id = ?').get(id) as QuestionRow | undefined;
  }
}

interface LiveQuestion {
  id: string;
  turnId: string;
  pending: PiHumanQuestion;
  canDeliver: () => boolean;
  timer: ReturnType<typeof setTimeout>;
  dispatched: boolean;
}

export class ActiveHumanQuestions {
  private readonly questions = new Map<string, LiveQuestion>();

  constructor(private readonly journal: HumanQuestions) {}

  offer(scope: { projectId: string; conversationId: string; turnId: string }, pending: PiHumanQuestion, canDeliver: () => boolean): string|undefined {
    if (!canDeliver() || this.questions.has(scope.turnId)) return;
    const record = this.journal.register(scope, pending.toolCallId, pending.question, pending.timeoutMs, pending.choices);
    if (!record) return;
    const gate: LiveQuestion = {
      id: record.id, turnId: record.turnId, pending, canDeliver, dispatched: false,
      timer: setTimeout(() => this.complete(gate, 'expired'), Math.max(0, Date.parse(record.expiresAt) - Date.now())),
    };
    gate.timer.unref();
    this.questions.set(record.turnId, gate);
    void pending.completion.then(outcome => this.complete(gate, outcome), () => this.complete(gate, 'unknown'));
    return record.id;
  }

  decide(request: DecisionRequest): Extract<HumanQuestionsResult, { kind: 'human_question' }> {
    const decision = this.journal.decide(request, item => {
      const gate = this.questions.get(item.turnId);
      return gate?.id === item.id && !gate.dispatched && gate.canDeliver();
    });
    const { question } = decision;
    const gate = this.questions.get(question.turnId);
    if (gate?.id === question.id) {
      if (decision.dispatch) {
        gate.dispatched = true;
        clearTimeout(gate.timer);
        gate.timer = setTimeout(() => this.complete(gate, 'unknown'), DELIVERY_EVIDENCE_TIMEOUT_MS);
        gate.timer.unref();
        const answer = request.decision;
        try { gate.pending.respond(answer.kind === 'answer' ? answer : { kind: 'dismiss' }); }
        catch { this.complete(gate, 'unknown'); }
      } else if (question.status === 'expired') this.complete(gate, 'expired');
    }
    return { kind: 'human_question', question: this.journal.get(question.id) };
  }

  abortTurn(turnId: string): void {
    const gate = this.questions.get(turnId);
    if (gate && !gate.dispatched) this.complete(gate, 'cancelled');
  }

  finishTurn(turnId: string): void {
    const gate = this.questions.get(turnId);
    if (gate) this.complete(gate, gate.dispatched ? 'unknown' : 'expired');
  }

  private complete(gate: LiveQuestion, outcome: Outcome): void {
    if (this.questions.get(gate.turnId) !== gate) return;
    clearTimeout(gate.timer);
    this.questions.delete(gate.turnId);
    this.journal.finish(gate.id, outcome);
  }
}

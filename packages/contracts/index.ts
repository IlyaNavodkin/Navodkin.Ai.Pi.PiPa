import {confirmsAgents,isAgentApproval,type AgentApproval,isProposalRequest,type ProposalRequest,type ChatSuggestion} from './workflow-proposal';
import { isAppearance, type AssistantAppearance } from './mascot';
import type {FeedEntry} from './chat-feed';
import {isShelfRequest,type ShelfRequest,type ShelfSnapshot} from './workspace-shelf';
import { isChatRewindRequest, type ChatRewindEvent, type ChatRewindRequest, type ChatRewindPreview, type ChatRewindResult } from './chat-rewind';
import { isBrowserAnnotation, type BrowserAnnotation, type BrowserInputOutcome, type BrowserInputRequest, type BrowserObserveCall } from './browser';
import { exampleIds, type ExampleId, type ExampleLocale, type InstalledExample } from './workflow-examples'
import { isWorkflowGraph, type WorkflowDefinition, type WorkflowGraph, type WorkflowRevision } from './workflow';
import { isWorkflowRunRequest, type WorkflowRunRequest, type WorkflowRunValue } from './workflow-run';
import { isWorkflowCommentRequest, type WorkflowCommentRequest, type WorkflowCommentResult, type WorkflowCommentsPage } from './workflow-comments';
import { isRecoveryInboxRequest, type RecoveryInbox, type RecoveryInboxRequest } from './recovery-inbox';
import type { WorkspaceDiagnostics } from './diagnostics';
import {isMemoryRequest,type MemoryRequest,type MemoryValue} from './chat-memory';
import { isProfileBackupRequest, type ProfileBackupRequest, type ProfileSnapshot } from './profile-backup';
import { isProjectRootRequest, type ProjectRootRequest } from './project-root';

export type { ProfileBackupRequest, ProfileSnapshot } from './profile-backup';
import { isProjectFileAttachment, isProjectFilesRequest, MAX_ATTACHED_FILES, type ProjectFileAttachment, type ProjectFilesRequest, type ProjectFilesResult } from './files';
import { isChatImage, type ChatImage } from './chat-image';
import { isProjectDiffRequest, type ProjectDiffRequest, type ProjectDiffResult } from './project-diff';
import { isProjectRevertRequest, type ProjectRevertPreview, type ProjectRevertRequest, type ProjectRevertResult } from './project-revert';
import { isProjectWorktreeRequest, type ProjectWorktreeRequest, type ProjectWorktreeValue } from './project-worktree';
import { isHumanQuestionsRequest, type HumanQuestionsRequest, type HumanQuestionsResult } from './human-questions';
import { isMcpRequest, type McpRequest, type McpValue } from './mcp';
import { isSkillIdList, isSkillRequest, type SkillRequest, type SkillValue } from './skills';
import { isChatGroupRequest, type ChatGroupRequest, type ChatGroupValue } from './chat-groups';
import { isArtifactExportBytesRequest, isArtifactRequest, type ArtifactExportBytesRequest, type ArtifactExportContent, type ArtifactRequest, type ArtifactValue } from './artifacts';

import {isChatHistoryRequest,type ChatHistoryRequest,type ChatHistoryPage,type ChatHistoryHits} from './chat-history-page';
import {isBrowserCaptureRead,type BrowserCaptureRead,type BrowserCaptureContent} from './browser-capture';
import {isSkillRevealRequest,type SkillRevealPath,type SkillRevealRequest} from './skill-reveal';
import type {LastInputUsage,ThinkingStage,ToolFailure,ToolInputSummary,ToolOutputSummary} from './activity-display';

export { ASK_HUMAN_CAPABILITY } from './human-questions';
export { SUBAGENT_CAPABILITY } from './subagent';

export const BROWSER_TOOL_CAPABILITY = 'browser';
export const BROWSER_INPUT_CAPABILITY = 'browser_input';
/** Accepted in earlier agent settings. The browser capability controls navigation. */
export const BROWSER_NAVIGATION_CAPABILITY = 'browser_navigation';

export interface PiToolActivity {
  id: string;
  name: string;
  callKey?: string;
  status: 'running' | 'succeeded' | 'failed' | 'unknown';
  browserOutcome?: BrowserInputOutcome;
  inputSummary?:ToolInputSummary;
  outputSummary?:ToolOutputSummary;
  occurredAt?:number;
  durationMs?:number;
  failure?:ToolFailure;
}

export type PiActivity =
  | { kind: 'thinking_display'; display: import('./chat-feed').ThinkingDisplay }
  | ({ kind: 'tool' } & PiToolActivity)
  | { kind: 'usage'; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?:number; lastInput?:LastInputUsage }
  | { kind: 'thinking'; stage?:ThinkingStage;occurredAt?:number;durationMs?:number };

export interface Project {
  id: string;
  root: string;
  title: string;
}

export type ConversationMode = 'work' | 'ask';

export interface ConversationModeChange {
  seq: number;
  conversationId: string;
  previousMode: ConversationMode;
  mode: ConversationMode;
  version: number;
  /** Imported history of a fork; does not advance the fork's own mode version. */
  inherited?: true;
}

export interface Conversation {
  titleVersion?: number;
  /** Always present on stored chats; optional for legacy snapshots. */
  mode?: ConversationMode;
  modeVersion?: number;
  agentBindingVersion?:number;
  id: string;
  projectId: string;
  title: string;
  agentRevisionId?: string | null;
  managedWorkflowRunId?: string;
  workflowBrowser?: true;
  managedSubagentId?: string;
  config?: ConversationConfig;
  appliedConfig?: ConversationConfig;
  configState?: ConversationConfigState;
  runtimeBlocked?: true;
  rewindRecovery?: {message:string;path?:string};
  queueRecovery?: {turnIds:string[];worker:'stopped'|'pending'|'unverified'};
  queueRecoveryVersion?:number;
}

export interface ConversationConfig { version: number; model: string; thinking: string }
/** Intent is persisted separately from the last successful observation. Absence means there is no exceptional state. */
export type ConversationConfigState = 'applying' | 'recovering' | 'rejected' | 'recovery_failed';
export function configurationNeedsChoice(state: ConversationConfigState | undefined): boolean {
  return state === 'rejected' || state === 'recovery_failed';
}
export type ConversationForkResult =
  | { status: 'succeeded'; conversation: Conversation }
  | { status: 'failed' | 'unknown'; error: string };

export const AGENT_PI_TOOLS = ['read', 'grep', 'find', 'ls'] as const;
export const AGENT_PROJECT_TOOLS = ['edit', 'write', 'powershell'] as const;
// Bash requires an explicit chat grant. Keep it out of Windows defaults and workflow proposals.
export const CHAT_PROJECT_TOOLS = [...AGENT_PROJECT_TOOLS, 'bash'] as const;
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface AgentSettings {
  readonly name: string;
  readonly description: string;
  readonly avatar: 'initials' | 'orbit' | 'grid' | 'beam';
  readonly appearance?: AssistantAppearance;
  readonly avatarTone: 'fern' | 'dusk' | 'clay' | 'iris';
  readonly model: string;
  readonly thinking: string;
  readonly instructions: string;
  readonly maxSubagents?: number;
  readonly piTools: readonly string[];
  readonly mcpTools: readonly string[];
  readonly skillCandidateIds?: readonly string[];
  readonly skillSnapshotIds?: readonly string[];
}

export interface AgentRevision {
  /** Source draft version for comparing a saved draft with its published snapshot. */
  readonly draftVersion?: number;
  readonly id: string;
  readonly name: string;
  readonly number: number;
  readonly settings: AgentSettings;
}

export interface AgentDefinition {
  readonly id: string;
  readonly name: string;
  readonly draft: AgentSettings;
  readonly draftVersion: number;
  readonly revisions: readonly AgentRevision[];
}

export interface PiModel {
  thinkingLevels?: (typeof PI_THINKING_LEVELS[number])[];
  id: string;
  name: string;
  thinking: boolean;
  provider?:string;
  contextWindow?:number;
  vision?:boolean;
}

export type TurnStatus = 'queued' | 'running' | 'cancelling' | 'cancelled' | 'succeeded' | 'failed' | 'interrupted';
export type TurnInputMode = 'steer' | 'follow_up';

type TurnInput = { inputMode: TurnInputMode; targetTurnId: string } | { inputMode?: undefined; targetTurnId?: undefined };

export type QueueAction =
  | {action:'pause'|'resume'}
  | {action:'clear'; ids:string[]}
  | {action:'edit'; turnId:string; message:string}
  | {action:'move'; turnId:string; targetId:string}
  | {action:'send'; turnId:string};

export interface Turn {
  queue?: {position:number; paused:boolean; next:boolean};
  id: string;
  conversationId: string;
  /** Assignment at enqueue time. null means plain Pi, absent means unknown in older history. */
  agentRevision?: Pick<AgentRevision, 'id' | 'name' | 'number'> | null;
  /** Mode effective at activation, not the current mode of the conversation. */
  mode?: ConversationMode;
  /** Timeline position in the event sequence; older imported turns may lack it. */
  historySeq?: number;
  rewindable?: true;
  message: string;
  text: string;
  status: TurnStatus;
  error: string | null;
  inputMode?: TurnInputMode;
  targetTurnId?: string;
  operation?: 'compact';
  annotations?: BrowserAnnotation[];
  fileAttachments?: ProjectFileAttachment[];
  image?: Pick<ChatImage,'width'|'height'>;
  feed?: FeedEntry[];
  activity?: {
    imageRemoved?:boolean;
    removedMarks?:string[];
    tools: PiToolActivity[];
    usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?:number; lastInput?:LastInputUsage };
    thinking?: string;
    thinkingObserved?: true;
    execution?: import('./activity-display').PiExecutionStatus;
  };
}

export interface Snapshot {
  projects: Project[];
  conversations: Conversation[];
  turns: Turn[];
  modeChanges?: ConversationModeChange[];
  watermark: number;
}

export interface TurnEvent {
  type: 'turn';
  seq: number;
  turn: Turn;
  conversation?: Conversation;
}

export type DesktopEvent = TurnEvent | ChatRewindEvent | {
  type: 'conversation.mode_changed';
  seq: number;
  change: ConversationModeChange;
  conversation: Conversation;
} | {type:'conversation.queue_recovery';seq:number;conversation:Conversation};

import { isInsightsRequest,type InsightsRequest,type UsageReport,type LogPage } from './insights';
export type DesktopRequest =
  | MemoryRequest
  | InsightsRequest
  | { type:'snapshot';conversationId?:string;view?:'shell' }
  | ChatHistoryRequest
  | { type: 'workspace.diagnostics' }
  | { type: 'project.create'; root: string }
  | { type: 'workspace.rename'; kind: 'project' | 'chat'; id: string; title: string }
  | ProjectFilesRequest
  | { type: 'project.files.suggest'; projectId: string; query: string }
  | ProjectDiffRequest
  | ProjectRevertRequest
  | ProjectWorktreeRequest
  | HumanQuestionsRequest
  | McpRequest
  | SkillRequest
  | ArtifactRequest
  | ChatGroupRequest
  | ShelfRequest
  | ChatRewindRequest
  | { type: 'conversation.create'; projectId: string; agentRevisionId?: string; mode?: ConversationMode }
  | { type: 'conversation.fork'; conversationId: string; requestId: string }
  | { type: 'conversation.agent'; conversationId:string;agentRevisionId:string|null;expectedVersion:number }
  | { type: 'conversation.mode'; conversationId: string; expectedVersion: number; mode: ConversationMode }
  | ({ type: 'conversation.config'; conversationId: string; expectedVersion: number; retry?: true } & Omit<ConversationConfig, 'version'>)
  | { type: 'conversation.compact'; conversationId: string; requestId: string }
  | { type: 'agent.list' }
  | { type: 'agent.save'; id: string; expectedVersion: number; settings: AgentSettings }
  | { type: 'agent.publish'; id: string; expectedVersion: number }
  | ProposalRequest
  | { type: 'workflow.list' }
  | { type: 'workflow.example.list' }
  | { type: 'workflow.example.install'; id: ExampleId; locale: ExampleLocale }
  | { type: 'workflow.save'; id: string; expectedVersion: number; graph: WorkflowGraph }
  | { type: 'workflow.publish'; id: string; expectedVersion: number }
  | { type: 'workflow.revision.get'; revisionId: string }
  | { type: 'pi.models.list' }
  | { type: 'chat.image.read'; conversationId: string; turnId: string }
  | { type: 'workflow.step.steer'; runId: string; conversationId: string; requestId: string; targetTurnId: string; message: string }
  | ({ type: 'turn.send'; agentApproval?:AgentApproval; conversationId: string; requestId: string; message: string; annotations?: BrowserAnnotation[]; fileAttachments?: ProjectFileAttachment[]; image?: ChatImage } & TurnInput)
  | ({type:'chat.queue'; conversationId:string} & QueueAction)
  | {type:'chat.recover';conversationId:string;requestId:string;version:number;turnIds:string[];confirmWorkerStopped?:true}
  | { type: 'turn.abort'; conversationId: string; turnId: string; onlyQueued?: true }
  | WorkflowRunRequest | WorkflowCommentRequest | RecoveryInboxRequest;

export type DesktopValue = MemoryValue | {kind:'chat_image';image:ChatImage} | import('./files').FileSuggestions | UsageReport | LogPage | Snapshot | Project | Conversation | ConversationForkResult | Turn | AgentDefinition | { agents: AgentDefinition[] } | { models: PiModel[] } |
  { proposals: ChatSuggestion[] } | WorkflowDefinition | WorkflowRevision | { workflows: WorkflowDefinition[] } | {examples:InstalledExample[]} | ProjectFilesResult | WorkflowRunValue | ProjectDiffResult | WorkspaceDiagnostics |
  ProjectRevertPreview | ProjectRevertResult | WorkflowCommentsPage | WorkflowCommentResult | RecoveryInbox | HumanQuestionsResult | McpValue | ArtifactValue |
  ChatGroupValue | ProjectWorktreeValue | SkillValue | ChatRewindPreview | ChatRewindResult | ShelfSnapshot | ChatHistoryPage | ChatHistoryHits;

import {validMarkImage,type MarkImage} from './browser-picker';
/** Only main can add the local PNG crops to a validated user command. */
export interface MarkedSend {type:'browser.annotation.send';request:Extract<DesktopRequest,{type:'turn.send'}>;images:MarkImage[]}
export type CoreRequest = MarkedSend | DesktopRequest | ProfileBackupRequest | ArtifactExportBytesRequest | ProjectRootRequest | SkillRevealRequest | BrowserCaptureRead;
export type CoreValue = DesktopValue | ProfileSnapshot | ArtifactExportContent | SkillRevealPath | BrowserCaptureContent;

export interface DesktopBridge {
  request(request: DesktopRequest): Promise<DesktopValue>;
  selectProject(locale?: 'ru' | 'en', folderName?: string): Promise<string | null>;
  onEvent(listener: (event: DesktopEvent) => void): () => void;
}

export type CoreResponse =
  | {notice:import('./notices').WorkspaceNotice}
  | { id: string; value: CoreValue } | { id: string; error: string } | { event: DesktopEvent }
  | { browserObserve: BrowserObserveCall } | { browserObserveCancel:string } | { browserInput: BrowserInputRequest } | { browserInputCancel: string }
  | { browserInputAuthority: { actionId: string; allowed: boolean } };

export function validWorkspaceTitle(value: unknown): value is string {
  return nonempty(value, 120) && !/[\x00-\x1f\x7f]/.test(value);
}

export function validFolderName(value: unknown): value is string {
  return validWorkspaceTitle(value) && value === value.trim() && !/[<>:"/\\|?*]|\.$/.test(value) &&
    !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(value);
}

function nonempty(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 && !value.includes('\0');
}

function version(value: unknown, minimum: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function text(value: unknown, limit: number): boolean {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0');
}

function toolList(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 64 && value.every(item => nonempty(item, 128));
}

function isAgentSettings(value: unknown): value is AgentSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  return text(fields.name, 80) && text(fields.description, 320) && text(fields.instructions, 8192) &&
    typeof fields.avatar === 'string' && ['initials', 'orbit', 'grid', 'beam'].includes(fields.avatar) &&
    (fields.appearance===undefined || isAppearance(fields.appearance)) &&
    typeof fields.avatarTone === 'string' && ['fern', 'dusk', 'clay', 'iris'].includes(fields.avatarTone) &&
    (fields.maxSubagents === undefined || (typeof fields.maxSubagents === 'number' && Number.isSafeInteger(fields.maxSubagents) && fields.maxSubagents > 0)) &&
    nonempty(fields.model, 320) && nonempty(fields.thinking, 32) && toolList(fields.piTools) && toolList(fields.mcpTools) &&
    fields.skillSnapshotIds === undefined && (fields.skillCandidateIds === undefined || isSkillIdList(fields.skillCandidateIds));
}

export function isDesktopRequest(value: unknown): value is DesktopRequest {
  if(isMemoryRequest(value))return true;
  if (isInsightsRequest(value)||isChatRewindRequest(value)||isShelfRequest(value)) return true;
  if (!value || typeof value !== 'object' || !('type' in value)) return false;
  switch (value.type) {
    case 'snapshot':
      return (!('view'in value)||value.view==='shell')&&(!('conversationId'in value)||value.conversationId===undefined||nonempty(value.conversationId,128));
    case 'chat.history.page':
    case 'chat.history.search':
      return isChatHistoryRequest(value);
    case 'workspace.diagnostics':
      return true;
    case 'project.create':
      return 'root' in value && nonempty(value.root, 32_767);
    case 'workspace.rename':
      return 'kind' in value && (value.kind === 'project' || value.kind === 'chat') &&
        'id' in value && nonempty(value.id, 128) && 'title' in value && validWorkspaceTitle(value.title);
    case 'project.files.suggest':
      return 'projectId' in value && nonempty(value.projectId,128) && 'query' in value &&
        typeof value.query === 'string' && value.query.length <= 4096 && !/[\x00-\x1f]/.test(value.query);
    case 'project.files.list':
    case 'project.files.media':
    case 'project.files.read':
      return isProjectFilesRequest(value);
    case 'project.diff.read':
      return isProjectDiffRequest(value);
    case 'project.revert.preview':
    case 'project.revert.apply':
      return isProjectRevertRequest(value);
    case 'project.worktree.preview':
    case 'project.worktree.create':
    case 'project.worktree.list':
    case 'project.worktree.review':
      return isProjectWorktreeRequest(value);
    case 'human.questions.list':
    case 'human.question.decide':
    case 'human.question.continue':
      return isHumanQuestionsRequest(value);
    case 'chat.group.list':
    case 'chat.group.create':
    case 'chat.group.rename':
    case 'chat.group.move':
      return isChatGroupRequest(value);
    case 'conversation.create':
      return 'projectId' in value && nonempty(value.projectId, 128) &&
        (!('mode' in value) || value.mode === 'ask' || value.mode === 'work') &&
        (!('agentRevisionId' in value) || value.agentRevisionId === undefined || nonempty(value.agentRevisionId, 128));
    case 'conversation.agent':
      return Object.keys(value).length===4&&'conversationId'in value&&nonempty(value.conversationId,128)&&
        'expectedVersion'in value&&version(value.expectedVersion,0)&&'agentRevisionId'in value&&
        (value.agentRevisionId===null||nonempty(value.agentRevisionId,128));
    case 'conversation.mode':
      return 'conversationId' in value && nonempty(value.conversationId, 128) &&
        'expectedVersion' in value && version(value.expectedVersion, 0) &&
        'mode' in value && (value.mode === 'work' || value.mode === 'ask');
    case 'conversation.config': {
      const thinking = 'thinking' in value ? value.thinking : undefined;
      return 'conversationId' in value && nonempty(value.conversationId, 128) &&
        'expectedVersion' in value && version(value.expectedVersion, 0) &&
        'model' in value && nonempty(value.model, 300) && /^\S+?\/\S+$/.test(value.model) &&
        (!('retry' in value) || value.retry === true) &&
        (thinking === 'default' || PI_THINKING_LEVELS.some(level => level === thinking));
    }
    case 'conversation.compact':
    case 'conversation.fork':
      return 'conversationId' in value && nonempty(value.conversationId, 128) && 'requestId' in value && nonempty(value.requestId, 128);
    case 'workflow.proposal.edit':
    case 'workflow.proposal.save':
    case 'workflow.proposal.list':
      return isProposalRequest(value);
    case 'workflow.example.install':
      return 'id' in value && exampleIds.some(id=>id===value.id) &&
        'locale' in value && (value.locale==='ru'||value.locale==='en');
    case 'workflow.example.list':
    case 'agent.list':
    case 'workflow.list':
    case 'pi.models.list':
      return true;
    case 'agent.save':
      return 'id' in value && nonempty(value.id, 128) && 'expectedVersion' in value && version(value.expectedVersion, 0) &&
        'settings' in value && isAgentSettings(value.settings);
    case 'agent.publish':
    case 'workflow.publish':
      return 'id' in value && nonempty(value.id, 128) && 'expectedVersion' in value && version(value.expectedVersion, 1);
    case 'workflow.save':
      return 'id' in value && nonempty(value.id, 128) && 'expectedVersion' in value && version(value.expectedVersion, 0) &&
        'graph' in value && isWorkflowGraph(value.graph);
    case 'workflow.revision.get':
      return 'revisionId' in value && nonempty(value.revisionId, 128);
    case 'chat.image.read':
      return 'conversationId' in value && nonempty(value.conversationId,128) && 'turnId' in value && nonempty(value.turnId,128);
    case 'workflow.step.steer':
      return Object.keys(value).length === 6 && 'runId' in value && nonempty(value.runId, 128) &&
        'conversationId' in value && nonempty(value.conversationId, 128) &&
        'targetTurnId' in value && nonempty(value.targetTurnId, 128) &&
        'requestId' in value && nonempty(value.requestId, 128) && 'message' in value && nonempty(value.message, 4096) &&
        !value.message.trimStart().startsWith('/') && !value.message.includes('\0');
    case 'turn.send':
      if('agentApproval' in value && (!isAgentApproval(value.agentApproval)||!('message' in value)||
        typeof value.message!=='string'||!confirmsAgents(value.message)||'inputMode' in value||
        'annotations' in value||'fileAttachments' in value||'image' in value))return false;
      return 'conversationId' in value && nonempty(value.conversationId, 128) &&
        (!('image' in value) || value.image === undefined || isChatImage(value.image) && !('inputMode' in value && value.inputMode)) &&
        'requestId' in value && nonempty(value.requestId, 128) && 'message' in value && nonempty(value.message, 32_768) &&
        (('inputMode' in value && value.inputMode !== undefined)
          ? (value.inputMode === 'steer' || value.inputMode === 'follow_up') && 'targetTurnId' in value && nonempty(value.targetTurnId, 128)
          : !('targetTurnId' in value) || value.targetTurnId === undefined) &&
        (!('annotations' in value) || value.annotations === undefined ||
          (Array.isArray(value.annotations) && value.annotations.length <= 4 && value.annotations.every(isBrowserAnnotation)&&
            (!('inputMode'in value&&value.inputMode)||!value.annotations.some(a=>a.sendImage)))) &&
        (!('fileAttachments' in value) || value.fileAttachments === undefined || Array.isArray(value.fileAttachments) &&
          value.fileAttachments.length <= MAX_ATTACHED_FILES && Array.from(value.fileAttachments).every(isProjectFileAttachment));
    case 'chat.queue':
      if (!('conversationId' in value && nonempty(value.conversationId,128) && 'action' in value)) return false;
      if (value.action==='pause' || value.action==='resume') return true;
      if (value.action==='clear') return 'ids' in value && Array.isArray(value.ids) && value.ids.length>0 &&
        value.ids.every(id=>nonempty(id,128));
      if (!('turnId' in value && nonempty(value.turnId,128))) return false;
      return value.action==='send' || (value.action==='edit' && 'message' in value && nonempty(value.message,32_768)) ||
        (value.action==='move' && 'targetId' in value && nonempty(value.targetId,128));
    case 'chat.recover':
      return 'conversationId' in value&&nonempty(value.conversationId,128)&&'requestId' in value&&nonempty(value.requestId,128)&&
        'version' in value&&typeof value.version==='number'&&Number.isSafeInteger(value.version)&&value.version>=0&&
        'turnIds' in value&&Array.isArray(value.turnIds)&&value.turnIds.length<=1000&&value.turnIds.every(id=>nonempty(id,128))&&
        new Set(value.turnIds).size===value.turnIds.length&&(!('confirmWorkerStopped' in value)||value.confirmWorkerStopped===true)&&
        Object.keys(value).length===('confirmWorkerStopped' in value?6:5);
    case 'turn.abort':
      return 'conversationId' in value && nonempty(value.conversationId, 128) && 'turnId' in value && nonempty(value.turnId, 128) &&
        (!('onlyQueued' in value) || value.onlyQueued === undefined || value.onlyQueued === true);
    default:
      return isMcpRequest(value) || isSkillRequest(value) || isArtifactRequest(value) || isWorkflowRunRequest(value) ||
        isWorkflowCommentRequest(value) || isRecoveryInboxRequest(value);
  }
}

export function isCoreRequest(value: unknown): value is CoreRequest {
  if(value&&typeof value==='object'&&'type' in value&&value.type==='browser.annotation.send'){
    return 'request' in value&&isDesktopRequest(value.request)&&value.request.type==='turn.send'&&'images' in value&&
      Array.isArray(value.images)&&value.images.length>0&&value.images.length<=4&&value.images.every(validMarkImage)
  }
  return isDesktopRequest(value) || isProfileBackupRequest(value) || isArtifactExportBytesRequest(value) || isProjectRootRequest(value) || isSkillRevealRequest(value) || isBrowserCaptureRead(value);
}

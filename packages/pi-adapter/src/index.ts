import {grantedProductTools,type ProductAccess} from '../../contracts/product-tools.js';
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { AGENT_PI_TOOLS, CHAT_PROJECT_TOOLS, BROWSER_INPUT_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY, BROWSER_TOOL_CAPABILITY,
  PI_THINKING_LEVELS, type AgentSettings, type ConversationMode } from "../../contracts/index.js";
import { isAskTool } from "../../contracts/chat-policy.js";
import { ASK_HUMAN_CAPABILITY } from "../../contracts/human-questions.js";
import { isSkillName, MAX_AGENT_SKILLS } from "../../contracts/skills.js";
import { SUBAGENT_CAPABILITY } from "../../contracts/subagent.js";
import { browserEnvironment, browserInputToolNames, browserNavigationToolNames, browserTabToolName,browserFilesListName,browserFileToolNames,
  browserToolNames, isBrowserConnection, type BrowserConnection } from "./browser-channel.js";
import type { PiHumanQuestion } from "./human-questions.js";
import { mcpExtensionEnv, mcpToolAlias, type McpConnectionOptions } from "./mcp-channel.js";
import { SUBAGENT_TOOL_NAME, subagentExtensionEnv, type SubagentConnectionOptions } from "./subagent-channel.js";
import { privateToolEnvironment, projectToolsEnv, selectedProjectTools } from "./project-tools-config.js";
import { encodeWorkspaceContext, WORKSPACE_CONTEXT_ENV, type WorkspaceContext } from "./workspace-context.js";
import type { ProjectInspectionOptions } from "./ask-project-inspection.js";
import { isRecord, type PiSessionConfiguration } from "./session.js";

export { PiWorkerRetirementError, PiWorkerUnresponsiveError } from "./session.js";
export type { PiCompactResult, PiInFlightKind, PiInFlightResult, PiSession, PiSessionConfiguration, PiTurnResult } from "./session.js";
export type { PiHumanQuestion, PiHumanQuestionDecision, PiHumanQuestionOutcome } from "./human-questions.js";

export class PiConfigurationError extends Error {
  override readonly name = "PiConfigurationError";
}

export type ConnectionOptions = { cwd: string; signal?: AbortSignal };
export type PiSessionOptions = ConnectionOptions & {
  sessionDir: string;
  sessionFile?: string;
  mode?: ConversationMode;
  scope?: WorkspaceContext["scope"];
  diagnostics?:WorkspaceContext["diagnostics"];
  agent?: AgentSettings;
  skills?: readonly { name: string; filePath: string; sha256?: string }[];
  browser?: BrowserConnection;
  mcp?: McpConnectionOptions;
  subagent?: SubagentConnectionOptions;
  configuration?: PiSessionConfiguration;
  design?: ProductAccess;
  onWorkflow?: (name:string,callId:string,args:unknown)=>unknown;
  onHumanQuestion?: (pending: PiHumanQuestion) => void;
  onWorkerSpawn?: (pid:number)=>void;
  onWorkerExit?: (pid:number)=>void;
};
type ModelIdentity = { provider: string; modelId: string };

const permittedTools: ReadonlySet<string> = new Set([...AGENT_PI_TOOLS, ...CHAT_PROJECT_TOOLS]);
const permittedThinking: ReadonlySet<string> = new Set(PI_THINKING_LEVELS);
export const MAX_CLONED_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
export function requestedModel(model: string | undefined): ModelIdentity | undefined {
  if (model === undefined || model === "default") return;
  const separator = model.indexOf("/");
  if (separator <= 0 || separator === model.length - 1 || /[\0\r\n]/.test(model)) {
    throw new PiConfigurationError("Укажите модель Pi в формате провайдер/модель.");
  }
  return { provider: model.slice(0, separator), modelId: model.slice(separator + 1) };
}

export function readAppliedConfiguration(state: Record<string, unknown>): PiSessionConfiguration {
  const { model, thinkingLevel } = state;
  if (!isRecord(model) || typeof model.provider !== "string" || !model.provider || model.provider.includes("/") ||
    typeof model.id !== "string" || !model.id || typeof thinkingLevel !== "string" || !permittedThinking.has(thinkingLevel)) {
    throw new PiConfigurationError("Pi не подтвердил текущие модель и уровень мышления.");
  }
  return { model: `${model.provider}/${model.id}`, thinking: thinkingLevel };
}

export async function findSessionFile(sessionDir: string, explicitPath?: string): Promise<string | undefined> {
  const entries = await readdir(sessionDir, { withFileTypes: true });
  const candidates = entries.filter((entry) => extname(entry.name).toLowerCase() === ".jsonl");
  if (candidates.length > 1 || candidates.some((candidate) => !candidate.isFile())) {
    throw new Error("Pi session directory has ambiguous or invalid transcripts.");
  }
  const candidate = candidates[0];
  const sessionFile = candidate && join(sessionDir, candidate.name);
  if (explicitPath !== undefined && (!sessionFile || relative(sessionFile, resolve(explicitPath)) !== "")) {
    throw new Error("The requested Pi transcript is missing from this chat's session directory.");
  }
  return sessionFile;
}

export async function verifyTranscriptCwd(sessionFile: string, cwd: string): Promise<void> {
  // Pi uses the working directory in the first JSONL record when resuming by path.
  const contents = createReadStream(sessionFile, { encoding: "utf8", highWaterMark: 4096 });
  let header = "";
  for await (const chunk of contents) {
    header += chunk;
    const end = header.indexOf("\n");
    if (end !== -1) {
      header = header.slice(0, end);
      break;
    }
    if (header.length > 65_536) throw new Error("Pi transcript has an invalid session header.");
  }
  try {
    const initial: unknown = JSON.parse(header);
    if (isRecord(initial) && initial.type === "session" && typeof initial.cwd === "string" &&
      isAbsolute(initial.cwd) && relative(cwd, await realpath(initial.cwd)) === "") return;
  } catch {
    // Keep transcript contents and filesystem details out of diagnostics.
  }
  throw new Error("Pi transcript does not belong to this project's working directory.");
}

export async function transcriptDigest(filename: string): Promise<string> {
  const hash = createHash("sha256");
  let length = 0;
  for await (const chunk of createReadStream(filename)) {
    length += chunk.length;
    if (length > MAX_CLONED_TRANSCRIPT_BYTES) throw new Error("Pi transcript exceeds the clone size limit.");
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export async function preparePiSession(options: PiSessionOptions) {
  const { agent, configuration, signal } = options;
  signal?.throwIfAborted();
  const skills = options.skills ?? [];
  const skillNames = skills.map(skill => skill.name);
  if (skills.length !== (agent?.skillSnapshotIds?.length ?? 0) || skills.length > MAX_AGENT_SKILLS ||
      new Set(skillNames).size !== skills.length || skills.some(skill => !isSkillName(skill.name) ||
        !isAbsolute(skill.filePath) || basename(skill.filePath) !== "SKILL.md")) {
    throw new PiConfigurationError("Скиллы Pi не совпадают с опубликованной ревизией агента.");
  }
  const model = requestedModel(configuration?.model ?? agent?.model);
  const requestedThinking = configuration?.thinking ?? agent?.thinking;
  const thinking = requestedThinking === "default" ? undefined : requestedThinking;
  const capabilities = agent?.piTools ?? AGENT_PI_TOOLS;
  const ask = options.mode === "ask";
  if (ask && (options.scope && options.scope !== "chat" || capabilities.some(tool => !isAskTool(tool)) ||
      options.browser !== undefined || options.mcp !== undefined || options.subagent !== undefined || agent?.mcpTools.length ||
      options.onHumanQuestion !== undefined && !capabilities.includes(ASK_HUMAN_CAPABILITY) ||
      process.platform === "win32" && !/^[a-z]:[\\/]/iu.test(options.cwd))) {
    throw new PiConfigurationError("Набор инструментов не соответствует ограниченному режиму Ask.");
  }
  const inspection: ProjectInspectionOptions | undefined = ask ? {
    skillFiles: skills.map(({ filePath, sha256 }) => {
      if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(sha256)) {
        throw new PiConfigurationError("В Ask не удалось подтвердить снимок текста скилла.");
      }
      return { filePath, sha256 };
    }),
  } : undefined;
  const tools = capabilities.filter(tool => tool !== BROWSER_TOOL_CAPABILITY && tool !== BROWSER_INPUT_CAPABILITY && tool !== BROWSER_NAVIGATION_CAPABILITY &&
    tool !== ASK_HUMAN_CAPABILITY && tool !== SUBAGENT_CAPABILITY && tool !== "workflow_design" && tool !== "agent_design");
  if (tools.some((tool) => !permittedTools.has(tool))) {
    throw new PiConfigurationError("Ревизия агента содержит неподдерживаемые инструменты Pi.");
  }
  const projectTools = selectedProjectTools(capabilities);
  if (projectTools.includes("bash") && (process.platform !== "darwin" || options.scope !== "chat" || options.mode !== "work")) {
    throw new PiConfigurationError("Bash доступен только агенту в режиме Work в чате на macOS.");
  }
  if (projectTools.includes("powershell") && process.platform !== "win32") {
    throw new PiConfigurationError("Инструмент PowerShell доступен только на Windows.");
  }
  const mcpTools = agent?.mcpTools ?? [];
  const mcp = options.mcp;
  if (mcpTools.length !== (mcp?.tools.length ?? 0) || mcp?.tools.some(tool => !mcpTools.includes(tool.id))) {
    throw new PiConfigurationError("Инструменты MCP не совпадают с опубликованной ревизией агента.");
  }
  const mcpEnv = mcp ? mcpExtensionEnv(mcp) : undefined;
  if (mcp) tools.push(...mcp.tools.map(tool => mcpToolAlias(tool.id)));
  const canDelegate = capabilities.includes(SUBAGENT_CAPABILITY);
  if (canDelegate !== Boolean(options.subagent)) throw new PiConfigurationError("Доступ к субагенту не совпадает с опубликованной ревизией агента.");
  const subagentEnv = options.subagent ? subagentExtensionEnv(options.subagent) : undefined;
  if (subagentEnv) tools.push(SUBAGENT_TOOL_NAME);
  const wantsBrowser = agent ? agent.piTools.includes(BROWSER_TOOL_CAPABILITY) : options.browser !== undefined;
  const allowsBrowserInput = agent?.piTools.includes(BROWSER_INPUT_CAPABILITY) === true;
  if (allowsBrowserInput && !wantsBrowser) {
    throw new PiConfigurationError("Для управления браузером требуется разрешение на просмотр общей вкладки.");
  }
  const browser = wantsBrowser ? options.browser : undefined;
  if (wantsBrowser && (!browser || !isBrowserConnection(browser))) {
    throw new PiConfigurationError("Для ревизии агента не настроен доступ к общему браузеру.");
  }
  if (browser) tools.push(...Object.values(browserToolNames), browserTabToolName, ...Object.values(browserNavigationToolNames));
  if(browser)tools.push(browserFilesListName)
  if (allowsBrowserInput) {
    tools.push(...Object.values(browserInputToolNames))
    if(capabilities.includes('read'))tools.push(browserFileToolNames.upload,browserFileToolNames.drop)
    if(capabilities.includes('write'))tools.push(browserFileToolNames.get)
  }
  const agentWantsHumanQuestions = agent?.piTools.includes(ASK_HUMAN_CAPABILITY) === true;
  const onHumanQuestion = !agent || agentWantsHumanQuestions ? options.onHumanQuestion : undefined;
  if (agentWantsHumanQuestions && !onHumanQuestion) {
    throw new PiConfigurationError("Для ревизии агента не настроены вопросы пользователю в этом чате.");
  }
  const onWorkflow = !ask && (options.scope ?? "chat") === "chat" ? options.onWorkflow : undefined;
  if (onWorkflow && options.design) tools.push(...grantedProductTools(options.design));
  if (onHumanQuestion) tools.push(ASK_HUMAN_CAPABILITY);
  if (thinking !== undefined && !permittedThinking.has(thinking)) {
    throw new PiConfigurationError("Указанный уровень thinking не поддерживается.");
  }
  const cwd = await realpath(options.cwd);
  if ((projectTools.length || ask) && relative(options.cwd, cwd) !== "") {
    throw new PiConfigurationError("Расположение папки проекта изменилось. Откройте её заново для запуска проектных инструментов.");
  }
  await mkdir(options.sessionDir, { recursive: true });
  const sessionDir = await realpath(options.sessionDir);
  const sessionFile = await findSessionFile(sessionDir, options.sessionFile);
  if (sessionFile) await verifyTranscriptCwd(sessionFile, cwd);

  const extensionPaths = [join(__dirname, "workspace-context-extension.js")];
  if (browser) extensionPaths.push(join(__dirname, "browser-extension.js"));
  if (mcpEnv) extensionPaths.push(join(__dirname, "mcp-extension.js"));
  if (subagentEnv) extensionPaths.push(join(__dirname, "subagent-extension.js"));
  if (onHumanQuestion) extensionPaths.push(join(__dirname, "human-question-extension.js"));
  if (projectTools.length) extensionPaths.push(join(__dirname, "project-tools-extension.js"));
  const privateEnv: Record<string, string> = {
    ...mcpEnv, ...subagentEnv,
    [WORKSPACE_CONTEXT_ENV]: encodeWorkspaceContext({ mode: options.mode ?? "work", scope: options.scope ?? "chat", tools, diagnostics:options.diagnostics }),
  };
  if (projectTools.length) privateEnv[projectToolsEnv] = projectTools.join(",");
  if (browser) {
    privateEnv[browserEnvironment.endpoint] = browser.endpoint;
    privateEnv[browserEnvironment.token] = browser.token;
    if (allowsBrowserInput) privateEnv[browserEnvironment.input] = "1";
  }
  return { cwd, sessionDir, sessionFile, model, thinking, tools, projectTools, skills, skillNames, extensionPaths, privateEnv, inspection,
    instructions: agent?.instructions ?? "", onHumanQuestion, onWorkflow };
}

export function piChildEnvironment(privateEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  // SDK hosts do not inherit the CLI --offline guard. This disables Pi's unrelated
  // startup update/catalog web requests, not the operator's configured model.
  env.PI_OFFLINE = "1";
  for (const key of Object.keys(env)) if (privateToolEnvironment.has(key.toUpperCase())) delete env[key];
  return Object.assign(env, privateEnv);
}

// Compatibility exports used by tests and callers; these invoke the same SDK runtime, never Pi CLI.
export async function startPiSession(options: PiSessionOptions) {
  const { createPiRuntime } = await import("./runtime.js");
  return createPiRuntime().open(options);
}
export async function listPiModels(options: ConnectionOptions) {
  const { createPiRuntime } = await import("./runtime.js");
  return createPiRuntime().models(options);
}
export async function clonePiTranscript(options: ConnectionOptions & { sourceDir:string; targetDir:string }) {
  const { createPiRuntime } = await import("./runtime.js");
  return createPiRuntime().clone(options);
}

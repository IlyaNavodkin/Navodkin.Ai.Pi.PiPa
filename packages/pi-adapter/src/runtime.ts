import { mkdtemp, mkdir, open as openPath, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { PI_THINKING_LEVELS, type PiModel } from "../../contracts/index.js";
import { PiConfigurationError, PiWorkerRetirementError, findSessionFile, MAX_CLONED_TRANSCRIPT_BYTES,
  piChildEnvironment, preparePiSession, readAppliedConfiguration, requestedModel, transcriptDigest,
  verifyTranscriptCwd, type ConnectionOptions, type PiSession, type PiSessionConfiguration, type PiSessionOptions } from "./index.js";
import { PiWorkerSession, type WorkerSessionOptions } from "./worker-session.js";
import { WORKER_PROTOCOL_VERSION, type WorkerCapabilitiesHandshake, type WorkerOpenOptions, type WorkerState } from "./worker-protocol.js";

export interface PiRuntimeOptions {
  /** Application packaging and local test harnesses can supply their own executable entry. Not read from IPC. */
  workerPath?: string;
  agentDir?: string;
  workerExecArgv?: string[];
}

function sameSet(expected: readonly string[], actual: readonly string[]) {
  return Array.isArray(actual) && expected.length === actual.length && new Set(actual).size === actual.length && expected.every(tool => actual.includes(tool));
}
function validState(state: WorkerState, planned: WorkerOpenOptions): void {
  if (!state || typeof state.sessionId !== "string" || !state.sessionId || state.isStreaming !== false ||
      state.isCompacting !== false || state.pendingMessageCount !== 0 || !sameSet(planned.tools, state.tools) ||
      (planned.inspection !== undefined) !== (state.projectInspection === "bounded") ||
      (!planned.ephemeral && (typeof state.sessionFile !== "string" || !isAbsolute(state.sessionFile) ||
        relative(planned.sessionDir, dirname(state.sessionFile)) !== "" ||
        (planned.sessionFile && relative(planned.sessionFile, state.sessionFile) !== "")))) {
    throw new PiConfigurationError("SDK Pi не подтвердил транскрипт или точный набор инструментов.");
  }
  if (planned.model && `${state.model?.provider}/${state.model?.id}` !== planned.model) {
    throw new PiConfigurationError("SDK Pi не подтвердил выбранную модель.");
  }
  if (planned.thinking && planned.thinking !== "default" && state.thinkingLevel !== planned.thinking) {
    throw new PiConfigurationError("SDK Pi не подтвердил выбранный уровень мышления.");
  }
}
function checkCapabilities(cap: WorkerCapabilitiesHandshake, hasQuestions: boolean, design = false) {
  if (!cap || cap.protocolVersion !== WORKER_PROTOCOL_VERSION || !Array.isArray(cap.commands) ||
      !["configure", "rebind", "prompt", "abort", "steer", "follow_up", "compact", "get_state", "get_available_models", "verify_capabilities", "close"].every(c => cap.commands.includes(c)) ||
      (design && !cap.commands.includes("workflow_response")) ||
      (hasQuestions && (!cap.ui?.bridge || !cap.ui.methods?.includes("input") || !cap.commands.includes("ui_response")))) {
    throw new PiConfigurationError("В комплекте Pi Pa несовместимый SDK-worker.");
  }
}

export function createPiRuntime({ workerPath = join(__dirname, "../../pi-worker/src/main.js"), agentDir = resolveAgentDir(), workerExecArgv }: PiRuntimeOptions = {}) {
  const spawnOptions = { workerPath, execArgv: workerExecArgv, env: piChildEnvironment(), agentDir };
  async function plan(options: PiSessionOptions) {
    const p = await preparePiSession(options);
    const open: WorkerOpenOptions = {
      version: WORKER_PROTOCOL_VERSION, cwd:p.cwd, agentDir, sessionDir:p.sessionDir,
      ...(p.sessionFile ? { sessionFile:p.sessionFile } : {}), tools:p.tools, extensionPaths:p.extensionPaths,
      skills:p.skills.map(s=>s.filePath), expectedSkills:p.skillNames, instructions:p.instructions, privateEnv:p.privateEnv,
      ...(p.inspection ? { inspection:p.inspection } : {}),
      ...(p.model ? {model:`${p.model.provider}/${p.model.modelId}`} : {}), ...(p.thinking ? {thinking:p.thinking} : options.configuration?.thinking === "default" ? {thinking:"default"} : {}),
    };
    return { open, onWorkflow:p.onWorkflow, onHumanQuestion:p.onHumanQuestion };
  }
  async function workerOpen(params: WorkerSessionOptions) {
    try { return await PiWorkerSession.open(params); }
    catch (error) {
      if (error instanceof PiWorkerRetirementError) throw error;
      throw new PiConfigurationError("SDK-worker Pi не запустился или не подтвердил конфигурацию. Проверьте сборку и настройки Pi.", { cause:error });
    }
  }
  async function open(options: PiSessionOptions): Promise<PiSession> {
    options.signal?.throwIfAborted();
    const initial = await plan(options);
    const { session, state, capabilities } = await workerOpen({ ...spawnOptions, ...initial.open, signal: options.signal,
      onWorkflow:initial.onWorkflow,onHumanQuestion:initial.onHumanQuestion,onWorkerSpawn:options.onWorkerSpawn,onWorkerExit:options.onWorkerExit });
    let applied: PiSessionConfiguration | undefined;
    let expected = initial.open;
    let sessionId = state.sessionId;
    let transcript = state.sessionFile;
    let usable = true;
    function requireUsable() {
      if (!usable) throw new PiConfigurationError("Этот SDK-worker требует остановки и сверки.");
    }
    function verifyAddress(observed: WorkerState) {
      if (observed.sessionId !== sessionId || observed.sessionFile !== transcript) {
        throw new PiConfigurationError("SDK-worker подтвердил другой транскрипт.");
      }
    }
    const empty = (value: readonly string[] | undefined) => Array.isArray(value) && value.length === 0;
    // Stable facade. A bad or lost live confirmation invalidates it even if the worker wrongly accepts another prompt.
    const live: PiSession = {
      get appliedConfiguration(){return applied;},
      async prompt(message,onText,onActivity,turnId,diagnostics,image,markImages,onAssistantStart,onExecution){
        requireUsable();
        return session.prompt(message,onText,onActivity,turnId,diagnostics,image,markImages,onAssistantStart,onExecution);
      },
      canSendInFlight:()=>usable&&session.canSendInFlight(),
      sendInFlight:(kind,message)=>usable?session.sendInFlight(kind,message):Promise.resolve("rejected"),
      async compact(onExecution){ requireUsable(); return session.compact(onExecution); },
      abort:session.abort.bind(session), close:session.close.bind(session),
      async configureLive(revision, desired) {
        requireUsable();
        const model = requestedModel(desired.model);
        if (!model) throw new PiConfigurationError("SDK Pi не получил явную модель.");
        try {
          const result = await session.configure(revision, { model:{provider:model.provider,id:model.modelId},
            thinkingLevel:desired.thinking, activeTools:expected.tools });
          if (!result || result.revision !== revision || !["applied","rejected","partial"].includes(result.outcome)) {
            throw new PiConfigurationError("SDK-worker вернул неподтверждённую ревизию настроек.");
          }
          if (result.outcome === "partial") { usable=false; return result; }
          verifyAddress(result.state);
          if (!sameSet(expected.tools,result.activeTools) || !Array.isArray(result.requestedTools) || !sameSet(expected.tools,result.requestedTools) ||
              !empty(result.mismatchedTools) || !empty(result.deniedTools) || !empty(result.missingTools) || !empty(result.residualTools)) {
            throw new PiConfigurationError("SDK-worker не подтвердил точный набор возможностей.");
          }
          if (result.outcome === "rejected") {
            validState(result.state, expected);
            const current = result.state.model ? readAppliedConfiguration({...result.state}) : undefined;
            if (result.reason !== "preflight_rejected" || current?.model !== applied?.model || current?.thinking !== applied?.thinking) {
              throw new PiConfigurationError("SDK-worker не подтвердил чистый отказ до изменения.");
            }
            return result;
          }
          if (result.reason !== "confirmed") throw new PiConfigurationError("SDK-worker не подтвердил исход изменения.");
          validState(result.state,{...expected, model:desired.model, thinking:desired.thinking === "default" ? undefined : desired.thinking});
          applied = readAppliedConfiguration({ ...result.state });
          expected = {...expected, model:desired.model, thinking:desired.thinking};
          return result;
        } catch (error) { usable=false; throw error; }
      },
      async rebindLive(newOptions) {
        requireUsable();
        newOptions.signal?.throwIfAborted();
        const next = await plan(newOptions);
        if (next.open.cwd !== expected.cwd || next.open.sessionDir !== expected.sessionDir) {
          throw new PiConfigurationError("Режим нельзя применить к другой рабочей области.");
        }
        checkCapabilities(capabilities, !!next.onHumanQuestion, !!next.onWorkflow);
        try {
          const nextState = await session.rebind(next.open, next.onHumanQuestion,next.onWorkflow);
          validState(nextState, next.open);
          if (next.open.sessionFile) verifyAddress(nextState);
          applied = nextState.model ? readAppliedConfiguration({ ...nextState }) : undefined;
          sessionId=nextState.sessionId; transcript=nextState.sessionFile; expected=next.open;
          return live;
        } catch (error) { usable=false; throw error; }
      },
    };
    try {
      checkCapabilities(capabilities, !!initial.onHumanQuestion, !!initial.onWorkflow);
      validState(state, initial.open);
      applied = state.model ? readAppliedConfiguration({...state}) : undefined;
      options.signal?.throwIfAborted();
      return live;
    } catch (error) {
      try { await session.close(); } catch (cause) { throw new PiWorkerRetirementError(cause); }
      throw error;
    }
  }
  async function models(options: ConnectionOptions): Promise<PiModel[]> {
    options.signal?.throwIfAborted();
    const cwd=await realpath(options.cwd);
    let session: PiWorkerSession;
    try {
      session=await PiWorkerSession.openCatalog({...spawnOptions,cwd,signal:options.signal});
    } catch (error) {
      if(error instanceof PiWorkerRetirementError) throw error;
      throw new PiConfigurationError("Не удалось открыть каталог моделей Pi.",{cause:error});
    }
    try {
        const available=await session.getAvailableModels();
        if (!Array.isArray(available) || available.some(m=>typeof m?.provider!=="string"||!m.provider||m.provider.includes("/")||
            typeof m.id!=="string"||!m.id||typeof m.name!=="string"||typeof m.reasoning!=="boolean")) throw new PiConfigurationError("Некорректный список моделей SDK Pi.");
        return available.map(m=>({id:`${m.provider}/${m.id}`,name:m.name,thinking:m.reasoning,provider:m.provider,
          ...(Array.isArray(m.thinkingLevels)?{thinkingLevels:PI_THINKING_LEVELS.filter(level=>m.thinkingLevels!.includes(level))}:{}),
          ...(typeof m.contextWindow==="number"&&Number.isSafeInteger(m.contextWindow)&&m.contextWindow>0&&m.contextWindow<=100_000_000?{contextWindow:m.contextWindow}:{}),
          ...(typeof m.vision==="boolean"?{vision:m.vision}:{})}));
    } finally {await session.close();}
  }
  async function clone(options: ConnectionOptions & {sourceDir:string;targetDir:string}) {
    options.signal?.throwIfAborted();
    const cwd=await realpath(options.cwd), sourceDir=await realpath(options.sourceDir).catch(()=>undefined);
    const sourceFile=sourceDir && await findSessionFile(sourceDir);
    if (!sourceFile || (await stat(sourceFile)).size>MAX_CLONED_TRANSCRIPT_BYTES) throw new PiConfigurationError("Не найден допустимый транскрипт Pi для ветки.");
    await verifyTranscriptCwd(sourceFile,cwd);const before=await transcriptDigest(sourceFile);
    await mkdir(options.targetDir);const targetDir=await realpath(options.targetDir);
    const profile=await mkdtemp(join(tmpdir(),"pi-pa-fork-"));
    try {
      const {session,capabilities}=await workerOpen({...spawnOptions,version:WORKER_PROTOCOL_VERSION,cwd,sessionDir:profile,tools:[],
        extensionPaths:[],skills:[],instructions:"",ephemeral:true,signal:options.signal});
      let target:string;
      try {checkCapabilities(capabilities,false);if(!capabilities.commands.includes("fork"))throw new Error("SDK-worker не поддерживает ветвление.");
        target=await session.forkTranscript(sourceFile,targetDir);
      } finally {await session.close();}
      if (!isAbsolute(target) || relative(targetDir,dirname(target))!=="" || relative(sourceFile,target)==="") throw new Error("SDK не подтвердил отдельный транскрипт.");
      if (!await findSessionFile(targetDir,target)) throw new Error("SDK не создал запись ветки.");
      await verifyTranscriptCwd(target,cwd);
      if(await transcriptDigest(sourceFile)!==before)throw new Error("Исходный транскрипт изменился при ветвлении.");
      options.signal?.throwIfAborted();
    } finally {await rm(profile,{recursive:true,force:true});}
  }
  async function rewind(options: ConnectionOptions & {sourceDir:string; targetDir:string; turnId:string}) {
    options.signal?.throwIfAborted();
    const cwd=await realpath(options.cwd), sourceDir=await realpath(options.sourceDir);
    const sourceFile=await findSessionFile(sourceDir);
    if(!sourceFile || (await stat(sourceFile)).size>MAX_CLONED_TRANSCRIPT_BYTES) throw new PiConfigurationError("Точная точка возврата Pi недоступна.");
    await verifyTranscriptCwd(sourceFile,cwd);
    const before=await transcriptDigest(sourceFile);
    await mkdir(options.targetDir,{mode:0o700});
    const targetDir=await realpath(options.targetDir);
    const profile=await mkdtemp(join(tmpdir(),"pi-pa-rewind-worker-"));
    try {
      const {session,capabilities}=await workerOpen({...spawnOptions,version:WORKER_PROTOCOL_VERSION,cwd,sessionDir:profile,tools:[],
        extensionPaths:[],skills:[],instructions:"",ephemeral:true,signal:options.signal});
      let staged: {file?:string;empty?:true};
      try {
        checkCapabilities(capabilities,false);
        if (!capabilities.commands.includes("rewind")) throw new Error("SDK-worker не подтвердил точный возврат.");
        staged=await session.prepareRewind(sourceFile,targetDir,options.turnId);
      } finally {await session.close();}
      if(!staged || (staged.empty===true ? staged.file!==undefined || (await findSessionFile(targetDir))!==undefined :
        typeof staged.file!=="string" || relative(targetDir,dirname(staged.file))!=="" || !await findSessionFile(targetDir,staged.file))) {
        throw new Error("SDK-worker не подтвердил отдельный префикс.");
      }
      if(staged.file) await verifyTranscriptCwd(staged.file,cwd);
      if(await transcriptDigest(sourceFile)!==before)throw new Error("Исходный транскрипт изменился до применения возврата.");
      if(process.platform==="linux")for(const directory of [targetDir,dirname(targetDir)]){
        const handle=await openPath(directory,"r");
        try{await handle.sync();}finally{await handle.close();}
      }
      options.signal?.throwIfAborted();
      return staged.file ? {file:staged.file,sha256:await transcriptDigest(staged.file)} : {empty:true as const};
    } finally {await rm(profile,{recursive:true,force:true});}
  }
  return {transport:"sdk" as const,open,models,clone,rewind};
}

function resolveAgentDir() {
  const configured=process.env.PI_CODING_AGENT_DIR;
  return configured && isAbsolute(configured) ? configured : join(homedir(),".pi","agent");
}

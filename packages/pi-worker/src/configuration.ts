import { PI_THINKING_LEVELS } from '../../contracts/index.js';
import type { WorkerConfigureResult, WorkerConfiguration, WorkerState } from '../../pi-adapter/src/worker-protocol.js';

const thinkingLevels: ReadonlySet<string> = new Set(PI_THINKING_LEVELS);
const unique = (names: readonly string[]) => [...new Set(names)].sort();
const minus = (from: readonly string[], remove: readonly string[]) => {
  const known = new Set(remove);
  return unique(from.filter(name => !known.has(name)));
};
function sameModel(a: WorkerState['model'], b: WorkerState['model']): boolean {
  return a?.provider === b?.provider && a?.id === b?.id;
}
function snapshot(state: WorkerState): WorkerState {
  // SDK registries may expose mutable arrays. An observation must not change after a setter runs.
  if (!Array.isArray(state.tools) || !state.tools.every(name => typeof name === 'string') ||
      typeof state.sessionId !== 'string' || state.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0) {
    throw new Error('SDK-worker state is not verifiably idle.');
  }
  return { ...state, ...(state.model ? { model: { ...state.model } } : {}), tools: [...state.tools] };
}

/** A setter can append to the transcript before throwing. There is deliberately no in-process rollback or un-fence. */
export class ConfigurationGate {
  private retired = false;
  get blocked(): boolean { return this.retired; }

  async apply(revision: number, config: WorkerConfiguration, read: () => WorkerState,
    valid: () => boolean, write: () => Promise<void>, ceiling?: ReadonlySet<string>): Promise<WorkerConfigureResult> {
    const observe = () => {
      try { return snapshot(read()); }
      catch {
        this.retired = true;
        throw new Error('The active worker configuration could not be verified.');
      }
    };
    const before = observe();
    const requestedTools = config.activeTools === undefined ? undefined : [...new Set(config.activeTools)];
    const allowed = (names: readonly string[]) => ceiling ? names.filter(name => ceiling.has(name)) : [...names];
    const denied = requestedTools ? minus(requestedTools, allowed(requestedTools)) : [];
    // Omitting activeTools keeps the exact current loadout. A model setter cannot silently expand it.
    const target = allowed(requestedTools ?? before.tools);
    function result(outcome: WorkerConfigureResult['outcome'], reason: WorkerConfigureResult['reason'],
      observed: WorkerState, expected: readonly string[]): WorkerConfigureResult {
      const missingTools = minus(expected, observed.tools);
      const residualTools = minus(observed.tools, expected);
      return { revision, outcome, reason, state: observed, activeTools: observed.tools,
        ...(requestedTools === undefined ? {} : { requestedTools }), deniedTools: denied, missingTools, residualTools,
        mismatchedTools: requestedTools === undefined ? unique([...missingTools, ...residualTools]) :
          unique([...minus(requestedTools, observed.tools), ...minus(observed.tools, requestedTools)]) };
    }
    if (this.retired) return result('partial', 'retirement_required', before, allowed(before.tools));
    if (minus(before.tools, allowed(before.tools)).length > 0) {
      this.retired = true;
      return result('partial', 'residual_capability', before, allowed(before.tools));
    }
    if (!valid()) return result('rejected', 'preflight_rejected', before, before.tools);
    let failed = false;
    try { await write(); } catch { failed = true; }
    const after = observe();
    // Even apparently unchanged state doesn't prove a throwing setter made no durable mutation.
    const explicitThinking = config.thinkingLevel !== undefined && config.thinkingLevel !== 'default';
    const thinkingMismatch = explicitThinking ? after.thinkingLevel !== config.thinkingLevel :
      config.model || config.thinkingLevel === 'default' ? !thinkingLevels.has(after.thinkingLevel ?? '') : before.thinkingLevel !== after.thinkingLevel;
    const mismatched = !sameModel(after.model, config.model ?? before.model) || thinkingMismatch ||
      before.sessionId !== after.sessionId || before.sessionFile !== after.sessionFile ||
      minus(target, after.tools).length > 0 || minus(after.tools, target).length > 0 || new Set(after.tools).size !== after.tools.length;
    if (failed || mismatched) {
      this.retired = true;
      return result('partial', minus(after.tools, target).length ? 'residual_capability' :
        failed ? 'setter_uncertain' : 'confirmation_mismatch', after, target);
    }
    return result('applied', 'confirmed', after, target);
  }
}

import type {BrowserCapture,BrowserCaptureView} from './browser-capture';
import type {ThinkingStage,LastInputUsage} from './activity-display';
import type {PiToolActivity,TurnStatus} from './index';

export const MAX_THINKING_BLOCK = 12_000;
export const MAX_THINKING_TURN = 32_000;
export type ThinkingDisplay = {text:string; truncated:boolean};

export type FeedData=
  | {kind:'prompt'} | {kind:'text';start:number;end:number}
  | {kind:'tool';tool:PiToolActivity}
  | {kind:'thinking';stage?:ThinkingStage;occurredAt?:number;durationMs?:number;display?:ThinkingDisplay}
  | {kind:'usage';input:number;output:number;cacheRead:number;cacheWrite:number;reasoning?:number;lastInput?:LastInputUsage}
  | {kind:'state';status:TurnStatus}
  | {kind:'child';callKey:string;conversationId:string;turnId:string;projectId:string}
  | {kind:'capture';capture:BrowserCapture;view?:BrowserCaptureView;removed?:boolean}
  | {kind:'limit'};
export type FeedEntry=FeedData & {seq:number};

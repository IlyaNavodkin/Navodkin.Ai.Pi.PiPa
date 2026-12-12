import type { JsonExportResult } from './json-export'

export interface WorkflowRunExportRequest { projectId: string; runId: string; locale?: 'ru' | 'en' }

export type WorkflowRunExportResult = JsonExportResult

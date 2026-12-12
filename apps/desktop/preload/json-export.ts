export interface DefinitionExportRequest {
  kind: 'agent' | 'workflow'
  revisionId: string
  locale?: 'ru' | 'en'
}

export type JsonExportResult =
  | { status: 'exported'; name: string; sizeBytes: number }
  | { status: 'cancelled' }
  | { status: 'error'; reason: 'busy' | 'unavailable' | 'invalid_snapshot' | 'limit' | 'invalid_destination' | 'exists' | 'unsupported_filesystem' | 'write_failed' }

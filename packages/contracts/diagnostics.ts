export interface WorkspaceDiagnostics {
  schemaVersion: number;
  projectCount: number;
  conversationCount: number;
  turnCounts: {
    queuedOrdinary: number;
    queuedSupplemental: number;
    running: number;
    interrupted: number;
  };
  pi: { active: number; idle: number; retiring: number };
  workflowCounts: { running: number; paused: number; waitingApproval: number };
}

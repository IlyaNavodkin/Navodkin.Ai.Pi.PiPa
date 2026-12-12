// Only for fixtures made from today’s complete schema and deliberately rewound.
export const dropChatConfigRecoverySchema = `
  ALTER TABLE conversations DROP COLUMN config_state;
`;

export const dropChatHistorySchema = `
  DROP TABLE IF EXISTS usage_observations;
  DROP INDEX IF EXISTS workflow_runnable;
  DROP INDEX IF EXISTS workflow_activation_steps;
  DROP INDEX IF EXISTS workflow_effect_browser;
  DROP INDEX IF EXISTS workflow_effect_mcp;
  ALTER TABLE conversations DROP COLUMN agent_binding_version;
  DROP TABLE IF EXISTS browser_captures;
  DROP TABLE IF EXISTS chat_feed;
  DROP TABLE IF EXISTS workspace_shelf;
  DROP TABLE IF EXISTS chat_archived_mode_events;
  DROP TABLE IF EXISTS chat_archived_turns;
  DROP TABLE IF EXISTS chat_rewinds;
  DROP TABLE IF EXISTS chat_turn_boundaries;
  ${dropChatConfigRecoverySchema}
  CREATE TABLE events_pre_history (seq INTEGER PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), type TEXT NOT NULL, data TEXT NOT NULL);
  INSERT INTO events_pre_history (seq, turn_id, type, data) SELECT seq, turn_id, type, data FROM events WHERE turn_id IS NOT NULL;
  DROP TABLE events;
  ALTER TABLE events_pre_history RENAME TO events;
  ALTER TABLE turns DROP COLUMN history_seq;
  ALTER TABLE turns DROP COLUMN mode;
`;

export const dropChatModeSchema = `
  ${dropChatHistorySchema}
  ALTER TABLE conversations DROP COLUMN mode_version;
  ALTER TABLE conversations DROP COLUMN mode;
`;

export const dropWorkflowParallelSchema = `
  ${dropChatModeSchema}
  DROP TABLE workflow_parallel_lanes;
  DROP TABLE workflow_parallel_runs;
  DROP INDEX workflow_parallel_active_lane;
  DROP INDEX workflow_single_agent;
  ALTER TABLE workflow_activations DROP COLUMN parallel_lane;
  CREATE UNIQUE INDEX workflow_single_agent ON workflow_activations ((1))
    WHERE kind = 'agent' AND status = 'running' AND parked = 0;
`;

export const dropChatGroupSchema = `
  ${dropWorkflowParallelSchema}
  DROP TABLE project_worktrees;
  DROP TABLE subagent_runs;
  DROP INDEX subagent_active_child_turns;
  DROP INDEX subagent_fenced_conversations;
  DROP TABLE workflow_result_resolutions;
  DROP TABLE human_question_continuations;
  DROP TABLE chat_group_requests;
  DROP TABLE chat_group_placements;
  DROP TABLE chat_groups;
  DROP INDEX chat_group_conversation_key;
`;

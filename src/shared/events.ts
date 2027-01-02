export type SseEventName =
  | 'connected'
  | 'session_created'
  | 'session_updated'
  | 'session_deleted'
  | 'message_created'
  | 'message_updated'
  | 'routed_message'
  | 'agent_created'
  | 'agent_updated'
  | 'agent_deleted'
  | 'channel_created'
  | 'config_updated'
  | 'write_proposal_created'
  | 'write_proposal_updated'
  | 'ledger_updated'
  | 'arena_updated'
  | 'watchdog_updated'
  | 'trace'
  | 'behavior'
  | 'turn_started'
  | 'turn_stream_delta'
  | 'turn_tool_activity'
  | 'turn_aborted'
  | 'turn_completed'
  | 'verify_stream_chunk'
  | 'worktree_updated'
  | 'delivery_updated'
  | 'budget_exceeded'
  | 'control_plane_updated'
  | 'visual_verify_completed'
  | 'plan_approval_requested'
  | 'tasks_updated'
  | 'provider_failover'
  | 'mcp_registry_updated'
  | 'model_pool_updated'
  | 'attachment_uploaded'
  | 'workflow_updated'
  | 'eval_progress'
  | 'steering_queued'
  | 'steering_consumed'
  | 'dlp_alert'
  | 'api_keys_updated'
  | 'subsession_harvested'
  | 'workspace_quota_exceeded'
  | 'flywheel_overnight_completed'
  | 'worker_job_log';

export interface TurnStreamDeltaPayload {
  turnId: string;
  sessionId: string | null;
  agentId: string;
  providerId: string;
  chunk: string;
  stream: 'stdout' | 'stderr' | 'delta' | 'status';
  at: string;
}

export interface VerifyStreamChunkPayload {
  sessionId: string;
  runId: string;
  chunk: string;
  stream: 'stdout' | 'stderr';
  at: string;
}

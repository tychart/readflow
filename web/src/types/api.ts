export type JobStatus =
  | "queued"
  | "rendering"
  | "paused"
  | "playing"
  | "completed"
  | "failed";
export type ChunkStatus =
  | "planned"
  | "queued"
  | "rendering"
  | "written"
  | "stale"
  | "failed"
  | "reprocessing"
  | "max_retries_exceeded";
export interface Chunk {
  index: number;
  status: ChunkStatus;
  duration_seconds: number;
  start_seconds: number;
  plan_version: number;
  version: number;
  voice_id: string;
  segment_url: string | null;
  peaks_url: string | null;
  deprecated: boolean;
  reprocessing: boolean;
  char_start: number;
  char_end: number;
}

export type ReadStatus = "unread" | "in_progress" | "read";

/**
 * Encodings offered when downloading a job's rendered audio. The server owns
 * what each one means (codec, bitrate, container); this list only names them.
 */
export type DownloadFormatName = "m4a" | "mp3" | "opus" | "flac" | "wav";

/** Server-derived listening state; never computed in the client. */
export interface JobProgress {
  fraction: number;
  read_status: ReadStatus;
  heard_chunks: number[];
  remaining_seconds: number;
  position_seconds: number;
}

export interface FolderBrief {
  id: string;
  name: string;
}

export interface JobSummary {
  id: string;
  title: string | null;
  status: JobStatus;
  voice_id: string;
  model_id: string;
  is_active_listening: boolean;
  /** This job ignores the scheduler's lookahead cap ("Render rest now"). */
  render_to_end: boolean;
  total_chunks_emitted: number;
  total_chunks_completed: number;
  buffered_seconds: number;
  completed_seconds: number;
  /** Library metadata; omitted on streamed summaries that do not need it. */
  folder_id?: string | null;
  progress?: JobProgress | null;
}

export interface JobDetail extends JobSummary {
  source_kind: string;
  source_text: string;
  plan_version: number;
  chunks: Chunk[];
  failed_reason: string | null;
  active_chunk_version?: Record<number, number>;
  /** Bumped when already-rendered audio is invalidated (a full re-render). */
  audio_epoch: number;
  /** Where the job lives and what plays next (server-computed folder order). */
  folder_path?: FolderBrief[];
  previous_job_id?: string | null;
  next_job_id?: string | null;
  /** 1-based position within the folder, for the reader's job stepper. */
  folder_index?: number | null;
  folder_count?: number | null;
  previous_job_title?: string | null;
  next_job_title?: string | null;
}

export interface ProgressUpdateResponse {
  job_id: string;
  position_seconds: number;
  progress: JobProgress;
}

export interface JobManifest {
  mime_type: string;
  init_segment_url: string | null;
  chunks: Chunk[];
  /** Take identity of the audio; part of the player's stream key. */
  audio_epoch: number;
}

export interface LibraryFolder {
  id: string;
  name: string;
  parent_id: string | null;
  position: number;
  /** Recursive live job count (nested folders included). */
  job_count: number;
  /** Direct sub-folder count. */
  folder_count: number;
  /** Chunk-weighted progress across the subtree. */
  progress_fraction: number;
}

export interface LibraryJob extends JobSummary {
  position: number;
}

export interface LibrarySnapshot {
  folders: LibraryFolder[];
  jobs: LibraryJob[];
  trash_count: number;
}

export interface TrashEntry {
  id: string;
  kind: "folder" | "job";
  name: string;
  parent_id: string | null;
  job_count: number;
  /** ISO-8601 instant with an explicit `Z`; render with `lib/time`. */
  created_at: string;
}

export interface LibraryItemRef {
  kind: "folder" | "job";
  id: string;
}

export interface ModelDefinition {
  id: string;
  display_name: string;
  description: string;
  size: string;
  precision: string;
  warnings: string[];
  is_default: boolean;
  /** Whether this package accepts a reference WAV + transcript. */
  supports_voice_cloning?: boolean;
}

/**
 * One account-owned voice.
 *
 * Every voice is an owned copy (seeded examples included), so there is no
 * built-in/custom distinction. `compatible_model_ids` is the user's assignment,
 * enforced by the server for job creation and voice changes.
 */
export interface Voice {
  id: string;
  display_name: string;
  description: string | null;
  reference_text: string;
  compatible_model_ids: string[];
  reference_audio_seconds: number | null;
  created_at: string | null;
}

/**
 * One account's settings, as the API stores them.
 *
 * The streaming buffer window is deliberately absent: it is device-local
 * (`state/playback-buffer.ts`) because it depends on the device's memory.
 */
export interface UserSettings {
  model_id: string | null;
  voice_id: string | null;
  /** Derived: the voice a new job uses when none is named. */
  default_voice_id: string | null;
  skip_back_seconds: number;
  skip_forward_seconds: number;
  playback_rate: number;
  continuous_play: boolean;
  motion_mode: "auto" | "reduced" | "always";
  show_conveyor: boolean;
  show_chunk_jump_buttons: boolean;
  smart_follow: boolean;
  conveyor_window_size: "auto" | "3" | "4" | "5";
}

export interface AdminConfig {
  max_prebuffer_seconds: number;
  target_buffer_seconds: number;
  /** Warming target for the next job in a playing folder; 0 disables it. */
  up_next_prebuffer_seconds: number;
  /** Opt-in lookahead cap in seconds; 0 (default) renders every job to the end. */
  render_ahead_seconds: number;
  /** Seconds without a playback report before a job stops counting as listened. */
  active_listener_timeout_seconds: number;
  plan_ahead_chunks: number;
  chunk_max_attempts: number;
  synthesis_timeout_seconds: number;
  /** Request-affinity windows; audio.cpp still owns actual model residency. */
  model_residency_batches: number;
  voice_residency_batches: number;
}

export interface QueueBatch {
  chunk_count: number;
  model_id: string | null;
  language: string | null;
  voice_id: string | null;
  /** ISO-8601 instant with an explicit `Z`, or null for a predicted request. */
  started_at: string | null;
}

/** One pending chunk plus the scheduler facts behind its ordering. */
export interface QueueChunk {
  job_id: string;
  job_title: string | null;
  job_status: JobStatus;
  job_is_active_listening: boolean;
  job_buffered_seconds: number;
  job_target_buffer_seconds: number;
  index: number;
  version: number;
  status: ChunkStatus;
  plan_version: number;
  voice_id: string;
  language: string;
  model_id: string;
  text: string;
  char_start: number;
  char_end: number;
  char_count: number;
  estimated_duration_seconds: number;
  duration_seconds: number;
  start_seconds: number;
  priority_band: number;
  priority_label: string;
  priority_reason: string;
  /** Position in the global pending priority order; 0 when not pending. */
  rank: number;
  is_pending: boolean;
  is_rendering: boolean;
  in_next_batch: boolean;
  /** ISO-8601 instants with an explicit `Z`; render with `lib/time`. */
  created_at: string;
  updated_at: string;
  error: string | null;
  versions: QueueChunkVersion[];
}

export interface QueueChunkVersion {
  version: number;
  status: ChunkStatus;
  deprecated: boolean;
}

/** A job plus its full chunk lifecycle, for the admin queue inspector. */
export interface QueueJobGroup {
  job_id: string;
  job_title: string | null;
  job_status: JobStatus;
  job_is_active_listening: boolean;
  job_buffered_seconds: number;
  job_target_buffer_seconds: number;
  model_id: string;
  language: string;
  voice_id: string;
  total_chunks: number;
  written_chunks: number;
  pending_chunks: number;
  failed_chunks: number;
  /** Characters of the source text the planner has not reached yet. */
  unplanned_chars: number;
  chunks_truncated: boolean;
  chunks: QueueChunk[];
}

export interface AdminQueue {
  /** ISO-8601 instant with an explicit `Z`. */
  generated_at: string;
  queue_depth: number;
  active_batch: QueueBatch | null;
  next_batch: QueueBatch | null;
  jobs: QueueJobGroup[];
}

export interface SchedulerState {
  queue_depth: number;
  /** Set while a request is rendering so the queue view can refresh live. */
  active_batch?: QueueBatch | null;
  /** Liveness of the scheduling loop; a stale tick or error means it is stuck. */
  running?: boolean;
  /** ISO-8601 instant with an explicit `Z`. */
  last_tick_at?: string | null;
  last_error?: string | null;
  consecutive_errors?: number;
  /** Set while dispatch is intentionally paused by a provider condition. */
  warning?: string | null;
  /** Model/voice the scheduler is currently committed to (see /api/status). */
  resident_model_id?: string | null;
  resident_voice_id?: string | null;
  model_residency_batches?: number;
  voice_residency_batches?: number;
}

/** Public snapshot of the scheduler's current request affinity. */
export interface RuntimeStatus {
  resident_model_id: string | null;
  resident_voice_id: string | null;
  model_state?: string;
  model_residency_batches: number;
  voice_residency_batches: number;
}

// Re-export types that moved to events.ts to keep existing imports working
export type {
  AdminState,
  TelemetrySnapshot as AdminStateTelemetry,
  WsEnvelope,
} from "./events";

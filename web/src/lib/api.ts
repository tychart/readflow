import { clearAuth } from "../app/auth/auth-store";
import type {
  AdminConfig,
  AdminQueue,
  AdminState,
  DownloadFormatName,
  JobDetail,
  JobManifest,
  JobSummary,
  LibraryItemRef,
  LibrarySnapshot,
  ModelDefinition,
  ProgressUpdateResponse,
  RuntimeStatus,
  TrashEntry,
  UserSettings,
  Voice,
} from "../types/api";
import type {
  AuthStatus,
  AuthUser,
  CreateUserPayload,
  LoginPayload,
  SetupPayload,
  UpdateUserPayload,
} from "../types/auth";
import { apiPath } from "./transport";

/**
 * API request error with path context for better debugging.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly path: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Pulls the human-readable `detail` out of a failed API response so the UI can
 * show why a request failed (size limits, unsupported model, …) instead of a
 * bare status code.
 */
async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    const payload = (await response.json()) as { detail?: unknown };
    if (typeof payload?.detail === "string") {
      return payload.detail;
    }
  } catch {
    // Non-JSON error bodies fall back to the status-based message.
  }
  return null;
}

/**
 * Makes a fetch request to the API with proper error handling.
 */
/**
 * Paths whose 401 is a normal answer rather than an expired session.
 *
 * A failed login is a 401 and must not bounce the user through the global
 * "session expired" handling; the status probe runs before there is a session at
 * all.
 */
const AUTH_ANONYMOUS_PATHS = [
  "/api/auth/login",
  "/api/auth/status",
  "/api/auth/setup",
];

/**
 * Makes a fetch request to the API with proper error handling.
 *
 * `credentials: "same-origin"` is required for the session cookie: the frontend
 * and the API share an origin (Vite proxy in dev, Caddy in production), and
 * without it every request would arrive anonymously.
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init?.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    if (
      response.status === 401 &&
      !AUTH_ANONYMOUS_PATHS.some((p) => path.startsWith(p))
    ) {
      // One place decides what an expired session means. The gate then renders
      // the login page, which is why no component needs its own 401 branch.
      clearAuth();
    }
    const detail = await readErrorDetail(response);
    throw new ApiError(
      detail ?? `Request failed: ${response.status}`,
      path,
      response.status,
    );
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

function parseDownloadFilename(
  contentDisposition: string | null,
  fallback: string,
) {
  if (!contentDisposition) {
    return fallback;
  }
  const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    return decodeURIComponent(utf8Match[1]);
  }
  const quotedMatch = contentDisposition.match(/filename="([^"]+)"/i);
  if (quotedMatch?.[1]) {
    return quotedMatch[1];
  }
  return fallback;
}

export const api = {
  /* ── Auth ─────────────────────────────────────────────── */

  /** Public bootstrap state: setup needed, session valid, current user. */
  authStatus: () => request<AuthStatus>(apiPath("/auth/status")),

  /** First-run setup. Succeeds once per install. */
  setup: (payload: SetupPayload) =>
    request<AuthStatus>(apiPath("/auth/setup"), {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  login: (payload: LoginPayload) =>
    request<AuthStatus>(apiPath("/auth/login"), {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  /** Idempotent: clears the cookie and the session row. */
  logout: () => request<void>(apiPath("/auth/logout"), { method: "POST" }),

  me: () => request<AuthUser>(apiPath("/auth/me")),

  /** Revokes every other session for this user. */
  changePassword: (currentPassword: string, newPassword: string) =>
    request<void>(apiPath("/auth/password"), {
      method: "POST",
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
      }),
    }),

  /* ── Admin: users and backup ──────────────────────────── */

  adminUsers: () =>
    request<{ users: AuthUser[] }>(apiPath("/admin/users")).then(
      (payload) => payload.users,
    ),

  createUser: (payload: CreateUserPayload) =>
    request<AuthUser>(apiPath("/admin/users"), {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateUser: (userId: string, payload: UpdateUserPayload) =>
    request<AuthUser>(apiPath(`/admin/users/${userId}`), {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  /** Streams a `pg_dump -Fc` of the database (admin only). */
  downloadBackup: async () => {
    const path = apiPath("/admin/backup");
    const response = await fetch(path, { credentials: "same-origin" });
    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw new ApiError(
        detail ?? `Request failed: ${response.status}`,
        path,
        response.status,
      );
    }
    return {
      blob: await response.blob(),
      filename: parseDownloadFilename(
        response.headers.get("content-disposition"),
        "readflow.dump",
      ),
    };
  },

  /** Fetches all jobs. */
  listJobs: () => request<JobSummary[]>(apiPath("/jobs")),

  /** Fetches a single job by ID. */
  getJob: (jobId: string) => request<JobDetail>(apiPath(`/jobs/${jobId}`)),

  /** Creates a new job from form data. */
  createJob: (formData: FormData) =>
    request<{ job: JobDetail }>(apiPath("/jobs"), {
      method: "POST",
      body: formData,
    }),

  /** Fetches the media manifest for a job. */
  getManifest: (jobId: string) =>
    request<JobManifest>(apiPath(`/jobs/${jobId}/manifest`)),

  /** Activates a job for listening. Returns a summary: playback transitions
   *  never change the document, so the reader keeps its loaded detail. */
  activateJob: (jobId: string) =>
    request<JobSummary>(apiPath(`/jobs/${jobId}/activate`), { method: "POST" }),

  /** Pauses a job. */
  pauseJob: (jobId: string) =>
    request<JobSummary>(apiPath(`/jobs/${jobId}/pause`), { method: "POST" }),

  /** Resumes a paused job. */
  resumeJob: (jobId: string) =>
    request<JobSummary>(apiPath(`/jobs/${jobId}/resume`), { method: "POST" }),

  /**
   * Lets this job ignore the scheduler's lookahead cap so it renders its whole
   * text (the reader's "Render rest now" action). Pausing still stops it.
   */
  renderJobToEnd: (jobId: string, enabled = true) =>
    request<JobSummary>(apiPath(`/jobs/${jobId}/render-to-end`), {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),

  /**
   * Changes the voice for chunks that are not rendered yet.
   *
   * `rerenderWritten` invalidates the whole job for one consistent take, which
   * also resets playback (the bumped `audio_epoch` makes the reader drop its
   * buffered media stream).
   */
  updateJobVoice: (jobId: string, voiceId: string, rerenderWritten = false) =>
    request<JobDetail>(apiPath(`/jobs/${jobId}/voice`), {
      method: "POST",
      body: JSON.stringify({
        voice_id: voiceId,
        rerender_written: rerenderWritten,
      }),
    }),

  /**
   * Records listening position and newly heard chunks. The heard list is
   * additive; the server unions it with what it already has.
   */
  updateProgress: (
    jobId: string,
    positionSeconds: number,
    isPlaying: boolean,
    heardChunkIndexes: number[] = [],
  ) =>
    request<ProgressUpdateResponse>(apiPath(`/jobs/${jobId}/progress`), {
      method: "POST",
      body: JSON.stringify({
        position_seconds: positionSeconds,
        is_playing: isPlaying,
        heard_chunk_indexes: heardChunkIndexes,
      }),
    }),

  /** Mark a whole job read/unread, or everything from a chunk onwards. */
  markJobRead: (jobId: string, read: boolean, fromChunk?: number | null) =>
    request<ProgressUpdateResponse>(apiPath(`/jobs/${jobId}/read`), {
      method: "POST",
      body: JSON.stringify({ read, from_chunk: fromChunk ?? null }),
    }),

  /** Toggle one chunk's heard mark. */
  setChunkHeard: (jobId: string, chunkIndex: number, heard: boolean) =>
    request<ProgressUpdateResponse>(
      apiPath(`/jobs/${jobId}/chunks/${chunkIndex}/heard`),
      {
        method: "POST",
        body: JSON.stringify({ heard }),
      },
    ),

  /* ── Library ──────────────────────────────────────────── */

  getLibrary: () => request<LibrarySnapshot>(apiPath("/library")),

  createFolder: (name: string, parentId: string | null = null) =>
    request<{
      id: string;
      name: string;
      parent_id: string | null;
      position: number;
    }>(apiPath("/folders"), {
      method: "POST",
      body: JSON.stringify({ name, parent_id: parentId }),
    }),

  renameFolder: (folderId: string, name: string) =>
    request<{ id: string; name: string }>(apiPath(`/folders/${folderId}`), {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),

  renameJob: (jobId: string, title: string) =>
    request<JobSummary>(apiPath(`/jobs/${jobId}`), {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),

  reorderLibrary: (
    parentId: string | null,
    folderIds: string[],
    jobIds: string[],
  ) =>
    request<void>(apiPath("/library/reorder"), {
      method: "POST",
      body: JSON.stringify({
        parent_id: parentId,
        folder_ids: folderIds,
        job_ids: jobIds,
      }),
    }),

  moveLibraryItems: (items: LibraryItemRef[], folderId: string | null) =>
    request<void>(apiPath("/library/move"), {
      method: "POST",
      body: JSON.stringify({ items, folder_id: folderId }),
    }),

  deleteLibraryItems: (items: LibraryItemRef[]) =>
    request<void>(apiPath("/library/delete"), {
      method: "POST",
      body: JSON.stringify({ items }),
    }),

  deleteFolderOnly: (folderId: string) =>
    request<void>(apiPath(`/folders/${folderId}/delete-only`), {
      method: "POST",
    }),

  markLibraryRead: (items: LibraryItemRef[], read: boolean) =>
    request<void>(apiPath("/library/read"), {
      method: "POST",
      body: JSON.stringify({ items, read }),
    }),

  getTrash: () => request<TrashEntry[]>(apiPath("/trash")),

  restoreTrash: (entryIds: string[]) =>
    request<void>(apiPath("/trash/restore"), {
      method: "POST",
      body: JSON.stringify({ entry_ids: entryIds }),
    }),

  purgeTrash: (entryIds: string[], empty = false) =>
    request<void>(apiPath("/trash/purge"), {
      method: "POST",
      body: JSON.stringify({ entry_ids: entryIds, empty }),
    }),

  /** Reprocess a specific chunk, optionally with new text/voice. */
  reprocessChunk: (
    jobId: string,
    chunkIndex: number,
    options?: {
      new_text?: string;
      new_voice_id?: string;
    },
  ) =>
    request<JobDetail>(
      apiPath(`/jobs/${jobId}/chunks/${chunkIndex}/reprocess`),
      {
        method: "POST",
        body: JSON.stringify(options ?? {}),
      },
    ),

  /** Set the active version for a chunk index. */
  setActiveVersion: (jobId: string, chunkIndex: number, version: number) =>
    request<JobDetail>(
      apiPath(`/jobs/${jobId}/chunks/${chunkIndex}/set-active-version`),
      {
        method: "POST",
        body: JSON.stringify({ version }),
      },
    ),

  /** Downloads the rendered audio for a job. */
  downloadJobAudio: async (
    jobId: string,
    format: DownloadFormatName = "m4a",
  ) => {
    const path = apiPath(`/jobs/${jobId}/download?format=${format}`);
    const response = await fetch(path, { credentials: "same-origin" });
    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw new ApiError(
        detail ?? `Request failed: ${response.status}`,
        path,
        response.status,
      );
    }
    return {
      blob: await response.blob(),
      filename: parseDownloadFilename(
        response.headers.get("content-disposition"),
        `readflow-job-${jobId}.${format}`,
      ),
    };
  },

  /** Lists installed, user-selectable synthesis models. */
  listModels: () => request<ModelDefinition[]>(apiPath("/models")),

  /** Lists the current account's voices (seeded examples included). */
  listVoices: () => request<Voice[]>(apiPath("/voices")),

  createVoice: (payload: {
    displayName: string;
    description?: string;
    referenceText: string;
    file: File;
    modelIds?: string[];
  }) => {
    const form = new FormData();
    form.set("display_name", payload.displayName);
    if (payload.description) form.set("description", payload.description);
    form.set("reference_text", payload.referenceText);
    form.set("file", payload.file);
    for (const modelId of payload.modelIds ?? []) {
      form.append("model_ids", modelId);
    }
    return request<Voice>(apiPath("/voices"), {
      method: "POST",
      body: form,
    });
  },

  /** Metadata only; use `replaceVoiceReference` to swap the audio. */
  updateVoice: (
    voiceId: string,
    payload: {
      display_name?: string;
      description?: string;
      reference_text?: string;
      model_ids?: string[];
    },
  ) =>
    request<Voice>(apiPath(`/voices/${voiceId}`), {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  /** Replace a voice's reference WAV (and optionally its transcript). */
  replaceVoiceReference: (
    voiceId: string,
    payload: { file: File; referenceText?: string },
  ) => {
    const form = new FormData();
    form.set("file", payload.file);
    if (payload.referenceText)
      form.set("reference_text", payload.referenceText);
    return request<Voice>(apiPath(`/voices/${voiceId}/reference`), {
      method: "PUT",
      body: form,
    });
  },

  deleteVoice: (voiceId: string) =>
    request<void>(apiPath(`/voices/${voiceId}`), { method: "DELETE" }),

  /** Relative URL for previewing a voice's reference audio. */
  voiceReferencePath: (voiceId: string) =>
    apiPath(`/voices/${encodeURIComponent(voiceId)}/reference`),

  /** One account's settings (reader dialog and settings page alike). */
  getSettings: () => request<UserSettings>(apiPath("/settings")),

  /** Partial update: only the provided fields change. */
  updateSettings: (settings: Partial<UserSettings>) =>
    request<UserSettings>(apiPath("/settings"), {
      method: "PUT",
      body: JSON.stringify(settings),
    }),

  /**
   * Current scheduler affinity hint; it does not claim remote model residency.
   * Used by the create form defaults and the reader's waiting note.
   */
  getStatus: () => request<RuntimeStatus>(apiPath("/status")),

  /** Fetches admin state including config, scheduler info, and telemetry. */
  getAdminState: () => request<AdminState>(apiPath("/admin/state")),

  /** Fetches the live synthesis queue for the admin inspector. */
  getAdminQueue: () => request<AdminQueue>(apiPath("/admin/queue")),

  /** Updates admin configuration. */
  updateAdminConfig: (config: Partial<AdminConfig>) =>
    request<AdminConfig>(apiPath("/admin/config"), {
      method: "POST",
      body: JSON.stringify(config),
    }),

  /** Resets an errored inference connection and clears the circuit breaker. */
  resetModel: () =>
    request<{ status: string }>(apiPath("/admin/model/reset"), {
      method: "POST",
    }),
};

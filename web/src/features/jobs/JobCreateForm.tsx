import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

import { useUserPreferences } from "../../hooks/useUserPreferences";
import { api } from "../../lib/api";
import { DEFAULT_MODEL_ID, FALLBACK_MODELS } from "../../lib/models";
import type { ModelDefinition, Voice } from "../../types/api";
import { VoiceManagerDialog } from "./VoiceManagerDialog";

interface JobCreateFormProps {
  onSubmit: (formData: FormData) => Promise<void>;
  folderId?: string | null;
}

function inputBase() {
  return [
    "w-full rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3.5 py-2.5",
    "text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-secondary)]/50",
    "transition focus:outline-none focus:border-[var(--amber)] focus:ring-1 focus:ring-[var(--amber)]",
  ].join(" ");
}

function labelClass() {
  return "block text-xs font-medium uppercase tracking-wider text-[var(--ink-secondary)] mb-1.5";
}

export function JobCreateForm({
  onSubmit,
  folderId = null,
}: JobCreateFormProps) {
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [voiceId, setVoiceId] = useState("");
  const [modelId, setModelId] = useState(DEFAULT_MODEL_ID);
  const [models, setModels] = useState<ModelDefinition[]>(FALLBACK_MODELS);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [voiceTouched, setVoiceTouched] = useState(false);
  const [modelTouched, setModelTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [managingVoices, setManagingVoices] = useState(false);
  const preferences = useUserPreferences();

  useEffect(() => {
    let cancelled = false;
    void Promise.all([api.listModels(), api.listVoices()])
      .then(([nextModels, nextVoices]) => {
        if (cancelled) return;
        setModels(nextModels.length ? nextModels : FALLBACK_MODELS);
        setVoices(nextVoices);
        setCatalogError(null);
      })
      .catch(() => {
        if (!cancelled) {
          setCatalogError(
            "Could not load models and voices. Reload to try again.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (modelTouched) return;
    const preferred = preferences?.model_id;
    if (preferred && models.some((model) => model.id === preferred)) {
      setModelId(preferred);
      return;
    }
    const defaultModel = models.find((model) => model.is_default) ?? models[0];
    if (defaultModel) setModelId(defaultModel.id);
  }, [modelTouched, models, preferences?.model_id]);

  const compatibleVoices = useMemo(
    () =>
      voices.filter((voice) => voice.compatible_model_ids.includes(modelId)),
    [modelId, voices],
  );

  useEffect(() => {
    if (
      voiceTouched &&
      compatibleVoices.some((voice) => voice.id === voiceId)
    ) {
      return;
    }
    const preferred = preferences?.voice_id;
    if (preferred && compatibleVoices.some((voice) => voice.id === preferred)) {
      setVoiceId(preferred);
      return;
    }
    setVoiceId(compatibleVoices[0]?.id ?? "");
  }, [compatibleVoices, preferences?.voice_id, voiceId, voiceTouched]);

  const rememberSelection = useCallback(
    (nextModelId: string, nextVoiceId: string) => {
      if (!nextVoiceId) return;
      void api
        .updatePreferences({
          model_id: nextModelId,
          voice_id: nextVoiceId,
        })
        .catch(() => {
          // Preference persistence is best-effort; creating the job is not.
        });
    },
    [],
  );

  const handleVoicesChanged = useCallback((nextVoices: Voice[]) => {
    setVoices(nextVoices);
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if ((!text.trim() && !file) || submitting || !voiceId) return;
    const formData = new FormData();
    if (folderId) formData.set("folder_id", folderId);
    if (title) formData.set("title", title);
    if (text.trim()) formData.set("text", text.trim());
    if (file) formData.set("file", file);
    formData.set("voice_id", voiceId);
    formData.set("model_id", modelId);
    setSubmitting(true);
    try {
      await onSubmit(formData);
      setText("");
      setTitle("");
      setFile(null);
    } finally {
      setSubmitting(false);
    }
  };

  const selectedModel =
    models.find((model) => model.id === modelId) ?? models[0];
  const canSubmit = Boolean((text.trim() || file) && voiceId && !submitting);
  const builtins = compatibleVoices.filter((voice) => voice.kind === "builtin");
  const custom = compatibleVoices.filter((voice) => voice.kind === "custom");

  return (
    <>
      <form
        className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-5"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <div className="flex flex-col gap-4">
          <div>
            <label className={labelClass()} htmlFor="job-title">
              Job title
            </label>
            <input
              className={inputBase()}
              id="job-title"
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Optional title"
              type="text"
              value={title}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  className="text-xs font-medium uppercase tracking-wider text-[var(--ink-secondary)]"
                  htmlFor="voice-select"
                >
                  Voice
                </label>
                <button
                  className="text-xs text-[var(--amber)] hover:underline"
                  onClick={() => setManagingVoices(true)}
                  type="button"
                >
                  Manage voices
                </button>
              </div>
              <select
                className={inputBase()}
                id="voice-select"
                onChange={(event) => {
                  const next = event.target.value;
                  setVoiceTouched(true);
                  setVoiceId(next);
                  rememberSelection(modelId, next);
                }}
                value={voiceId}
              >
                {builtins.length ? (
                  <optgroup label="Built-in">
                    {builtins.map((voice) => (
                      <option key={voice.id} value={voice.id}>
                        {voice.display_name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {custom.length ? (
                  <optgroup label="My voices">
                    {custom.map((voice) => (
                      <option key={voice.id} value={voice.id}>
                        {voice.display_name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </div>
            <div>
              <label className={labelClass()} htmlFor="model-select">
                Model
              </label>
              <select
                className={inputBase()}
                id="model-select"
                onChange={(event) => {
                  const next = event.target.value;
                  setModelTouched(true);
                  setVoiceTouched(false);
                  setModelId(next);
                  rememberSelection(next, voiceId);
                }}
                value={modelId}
              >
                {models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.display_name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {selectedModel ? (
            <div className="rounded-lg border border-[var(--line)] bg-[var(--surface-raised)] px-3.5 py-2.5 text-xs text-[var(--ink-secondary)]">
              <p>{selectedModel.description}</p>
              {selectedModel.warnings.map((warning) => (
                <p className="mt-1 text-[var(--amber)]" key={warning}>
                  {warning}
                </p>
              ))}
            </div>
          ) : null}
          {catalogError ? (
            <p className="text-xs text-[var(--rose)]" role="alert">
              {catalogError}
            </p>
          ) : null}

          <div>
            <label className={labelClass()} htmlFor="job-text">
              Text source
            </label>
            <textarea
              className={`${inputBase()} min-h-44 resize-y`}
              id="job-text"
              onChange={(event) => setText(event.target.value)}
              placeholder="Paste long-form text here…"
              rows={8}
              value={text}
            />
          </div>

          <div className="rounded-lg border border-dashed border-[var(--line)] bg-[var(--canvas)]/50 p-4 transition hover:border-white/20">
            <span className="mb-2 block text-xs font-medium text-[var(--ink-secondary)]">
              Upload .txt instead
            </span>
            <input
              accept=".txt"
              aria-label="Upload text file"
              className="block w-full text-xs text-[var(--ink-secondary)] file:mr-3 file:rounded-md file:border-0 file:bg-[var(--surface-raised)] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-[var(--ink-primary)] hover:file:brightness-110"
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
              type="file"
            />
            {file ? (
              <p className="mt-1.5 text-xs text-[var(--ink-secondary)]">
                {file.name} ({(file.size / 1024).toFixed(1)} KB)
              </p>
            ) : null}
          </div>

          <button
            className={`rounded-lg px-5 py-2.5 text-sm font-semibold transition ${
              canSubmit
                ? "bg-[var(--amber)] text-[var(--canvas)] hover:brightness-110"
                : "cursor-not-allowed bg-[var(--surface-raised)] text-[var(--ink-secondary)]/50"
            }`}
            disabled={!canSubmit}
            type="submit"
          >
            {submitting ? "Creating…" : "Create job"}
          </button>
        </div>
      </form>

      <VoiceManagerDialog
        onChanged={handleVoicesChanged}
        onClose={() => setManagingVoices(false)}
        open={managingVoices}
      />
    </>
  );
}

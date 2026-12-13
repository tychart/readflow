import { useEffect, useMemo, useRef, useState } from "react";

import { ConfirmDialog } from "../../components/ConfirmDialog";
import { api } from "../../lib/api";
import { FALLBACK_MODELS } from "../../lib/models";
import { useAppStore } from "../../state/store";
import type { ModelDefinition, Voice } from "../../types/api";
import { VoiceEditorDialog } from "./VoiceEditorDialog";

interface VoiceLibraryPanelProps {
  /** Called whenever the list changes, for surfaces that keep their own copy. */
  onChanged?: (voices: Voice[]) => void;
}

function formatSeconds(value: number | null): string {
  return value === null ? "unknown length" : `${value.toFixed(1)}s`;
}

/**
 * The one voice-management surface, used by Settings → Voices and by the
 * create-job dialog. Splitting it would let the two drift apart.
 */
export function VoiceLibraryPanel({ onChanged }: VoiceLibraryPanelProps) {
  const [voices, setVoices] = useState<Voice[]>([]);
  const [models, setModels] = useState<ModelDefinition[]>(FALLBACK_MODELS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Voice | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleteCandidate, setDeleteCandidate] = useState<Voice | null>(null);
  const [deleting, setDeleting] = useState(false);

  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void Promise.all([api.listVoices(), api.listModels()])
      .then(([nextVoices, nextModels]) => {
        if (cancelled) return;
        setVoices(nextVoices);
        if (nextModels.length) setModels(nextModels);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(
            reason instanceof Error ? reason.message : "Could not load voices.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Tell a surface that keeps its own copy (the create-job form) after any
  // mutation, without making its callback a render-time dependency.
  useEffect(() => {
    // Keep the workspace copy in sync (the reader's voice-change menu reads it),
    // and tell a surface that keeps its own copy (the create-job form).
    useAppStore.getState().setVoices(voices);
    onChangedRef.current?.(voices);
  }, [voices]);

  const existingNames = useMemo(
    () => voices.map((voice) => voice.display_name),
    [voices],
  );

  const handleSaved = (saved: Voice) => {
    setVoices((previous) => {
      const next = previous.filter((voice) => voice.id !== saved.id);
      return [...next, saved].sort((a, b) =>
        a.display_name.localeCompare(b.display_name),
      );
    });
  };

  const deleteVoice = async (voice: Voice) => {
    if (deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteVoice(voice.id);
      setVoices((previous) => previous.filter((item) => item.id !== voice.id));
      setDeleteCandidate(null);
    } catch (reason) {
      setDeleteCandidate(null);
      setError(
        reason instanceof Error
          ? reason.message
          : "Could not delete the voice.",
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-[var(--ink-primary)]">
            Your voices
          </h2>
          <p className="mt-1 max-w-prose text-xs leading-relaxed text-[var(--ink-secondary)]">
            Each voice is a short reference recording plus its exact transcript.
            Suzy and Howard are examples you can keep, change or delete.
          </p>
        </div>
        <button
          className="rounded-lg bg-[var(--amber)] px-4 py-2 text-xs font-semibold text-[var(--canvas)] transition-opacity hover:opacity-90"
          onClick={() => setCreating(true)}
          type="button"
        >
          Add voice
        </button>
      </div>

      {error ? (
        <p
          className="rounded-lg border border-[var(--rose)]/40 bg-[var(--rose)]/10 px-3 py-2 text-xs text-[var(--rose)]"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      {loading ? (
        <p className="text-xs text-[var(--ink-secondary)]">Loading voices…</p>
      ) : voices.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--line)] px-4 py-8 text-center">
          <p className="text-sm text-[var(--ink-primary)]">No voices yet.</p>
          <p className="mt-1 text-xs text-[var(--ink-secondary)]">
            Add a reference recording to start creating jobs.
          </p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {voices.map((voice) => (
            <li
              className="flex min-w-0 flex-col rounded-xl border border-[var(--line)] bg-[var(--surface-raised)]/40 p-4"
              key={voice.id}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-semibold text-[var(--ink-primary)]">
                    {voice.display_name}
                  </h3>
                  <p className="mt-0.5 text-[11px] text-[var(--ink-secondary)]">
                    {formatSeconds(voice.reference_audio_seconds)}
                    {voice.description ? ` · ${voice.description}` : ""}
                  </p>
                </div>
              </div>

              <div className="mt-2 flex flex-wrap gap-1">
                {voice.compatible_model_ids.length === 0 ? (
                  <span className="text-[11px] text-[var(--ink-secondary)]">
                    Not assigned to any model
                  </span>
                ) : (
                  voice.compatible_model_ids.map((modelId) => (
                    <span
                      className="rounded-full border border-[var(--line)] px-2 py-0.5 text-[10px] text-[var(--ink-secondary)]"
                      key={modelId}
                    >
                      {models.find((model) => model.id === modelId)
                        ?.display_name ?? modelId}
                    </span>
                  ))
                )}
              </div>

              {/* biome-ignore lint/a11y/useMediaCaption: the transcript is the voice's caption and is edited in the voice dialog */}
              <audio
                aria-label={`Reference audio for ${voice.display_name}`}
                className="mt-3 w-full"
                controls
                preload="none"
                src={api.voiceReferencePath(voice.id)}
              />

              <div className="mt-3 flex items-center gap-3">
                <button
                  className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-primary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
                  onClick={() => setEditing(voice)}
                  type="button"
                >
                  Edit
                </button>
                <button
                  className="text-xs font-medium text-[var(--rose)] transition-opacity hover:opacity-80"
                  onClick={() => setDeleteCandidate(voice)}
                  type="button"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <VoiceEditorDialog
        existingNames={existingNames}
        models={models}
        onClose={() => setCreating(false)}
        onSaved={handleSaved}
        open={creating}
        voice={null}
      />
      <VoiceEditorDialog
        existingNames={existingNames}
        models={models}
        onClose={() => setEditing(null)}
        onSaved={handleSaved}
        open={editing !== null}
        voice={editing}
      />

      {deleteCandidate ? (
        <ConfirmDialog
          confirmLabel={deleting ? "Deleting…" : "Delete voice"}
          description={`Delete “${deleteCandidate.display_name}”? The reference audio and transcript are removed. This is only allowed when no job uses the voice.`}
          onCancel={() => setDeleteCandidate(null)}
          onConfirm={() => void deleteVoice(deleteCandidate)}
          title="Delete this voice?"
          tone="danger"
        />
      ) : null}
    </div>
  );
}

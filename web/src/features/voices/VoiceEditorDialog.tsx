import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/dialog";
import { api } from "../../lib/api";
import {
  MAX_REFERENCE_SECONDS,
  MIN_REFERENCE_SECONDS,
  type PreparedReference,
  prepareReferenceAudio,
} from "../../lib/audio-wav";
import type { ModelDefinition, Voice } from "../../types/api";
import { type RecorderStatus, useVoiceRecorder } from "./useVoiceRecorder";

interface VoiceEditorDialogProps {
  open: boolean;
  onClose: () => void;
  onSaved: (voice: Voice) => void;
  /** The voice being edited; null creates a new one. */
  voice: Voice | null;
  models: ModelDefinition[];
  /** Existing names, so a duplicate is caught before the request. */
  existingNames: string[];
}

type AudioSource = "recorded" | "uploaded";

const inputClass =
  "mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--ink-primary)] focus:border-[var(--amber)] focus:outline-none";

/**
 * Marks a field the server rejects without.
 *
 * The asterisk is generated content, so it is decoration for the eye only: it
 * stays out of the label's text (which is the control's accessible name) and
 * the required state is carried by `aria-required` instead.
 */
const REQUIRED_STAR =
  "after:ml-0.5 after:text-[var(--rose)] after:content-['*']";

function formatSeconds(seconds: number): string {
  return `${seconds.toFixed(1)}s`;
}

/**
 * Create or edit one reference voice.
 *
 * The audio is always re-encoded to mono 24 kHz PCM WAV in the browser
 * (`lib/audio-wav`), whether it was recorded or uploaded, so the server only
 * ever validates one format.
 *
 * Nothing the listener typed or recorded is ever dropped by a single tap: every
 * dismissal path (the close button, Cancel, the backdrop, Escape) goes through
 * `requestClose`, which asks before discarding a dirty form. Losing minutes of
 * a recording to a mistap was the whole reason this exists.
 */
export function VoiceEditorDialog({
  open,
  onClose,
  onSaved,
  voice,
  models,
  existingNames,
}: VoiceEditorDialogProps) {
  const capableModels = useMemo(
    () => models.filter((model) => model.supports_voice_cloning !== false),
    [models],
  );
  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [transcript, setTranscript] = useState("");
  const [modelIds, setModelIds] = useState<ReadonlySet<string>>(new Set());
  const [audio, setAudio] = useState<PreparedReference | null>(null);
  const [audioSource, setAudioSource] = useState<AudioSource | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recorder = useVoiceRecorder();
  const preparedFromBlobRef = useRef<Blob | null>(null);
  /** The form state the dialog opened with; a difference means unsaved work. */
  const baselineRef = useRef<string | null>(null);

  const prepare = useCallback(async (source: Blob, origin: AudioSource) => {
    setPreparing(true);
    setAudioError(null);
    try {
      const prepared = await prepareReferenceAudio(source);
      setAudio(prepared);
      setAudioSource(origin);
    } catch (reason) {
      setAudio(null);
      setAudioSource(null);
      setAudioError(
        reason instanceof Error ? reason.message : "Could not read that audio.",
      );
    } finally {
      setPreparing(false);
    }
  }, []);

  // Reset the form whenever the dialog opens or targets another voice.
  useEffect(() => {
    if (!open) {
      baselineRef.current = null;
      // A mic request started just before the master tap is still in flight;
      // cancelling it means a stream that arrives late is stopped instead of
      // quietly recording in a closed dialog.
      recorder.cancel();
      return;
    }
    const nextName = voice?.display_name ?? "";
    const nextDescription = voice?.description ?? "";
    const nextTranscript = voice?.reference_text ?? "";
    const nextModelIds = new Set(
      voice
        ? voice.compatible_model_ids
        : capableModels.map((model) => model.id),
    );
    setDisplayName(nextName);
    setDescription(nextDescription);
    setTranscript(nextTranscript);
    setModelIds(nextModelIds);
    baselineRef.current = formSignature({
      name: nextName,
      description: nextDescription,
      transcript: nextTranscript,
      modelIds: nextModelIds,
    });
    setAudio(null);
    setAudioSource(null);
    setAudioError(null);
    setError(null);
    setPreparing(false);
    setConfirmDiscard(false);
    preparedFromBlobRef.current = null;
    recorder.cancel();
  }, [open, voice, capableModels, recorder.cancel]);

  // A recording that stopped by itself (the 60s cap) still becomes the draft.
  const consumeRecording = recorder.consume;
  useEffect(() => {
    const blob = recorder.blob;
    if (!open || !blob || blob === preparedFromBlobRef.current) return;
    preparedFromBlobRef.current = blob;
    void prepare(blob, "recorded");
    consumeRecording();
  }, [open, prepare, recorder.blob, consumeRecording]);

  const previewUrl = useMemo(
    () => (audio ? URL.createObjectURL(audio.file) : null),
    [audio],
  );
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) await prepare(file, "uploaded");
  };

  const currentSignature = formSignature({
    name: displayName,
    description,
    transcript,
    modelIds,
  });
  const isDirty =
    open &&
    (audio !== null ||
      preparing ||
      recorder.status === "recording" ||
      recorder.blob !== null ||
      (baselineRef.current !== null &&
        currentSignature !== baselineRef.current));

  const duration = audio?.seconds ?? voice?.reference_audio_seconds ?? null;
  const nameTaken =
    displayName.trim() !== "" &&
    existingNames.some(
      (name) =>
        name.toLowerCase() === displayName.trim().toLowerCase() &&
        name.toLowerCase() !== voice?.display_name.toLowerCase(),
    );

  const canSave =
    !saving &&
    !preparing &&
    displayName.trim().length > 0 &&
    !nameTaken &&
    transcript.trim().length > 0 &&
    modelIds.size > 0 &&
    (audio !== null || voice !== null) &&
    duration !== null &&
    duration >= MIN_REFERENCE_SECONDS &&
    duration <= MAX_REFERENCE_SECONDS;

  const toggleModel = (modelId: string) => {
    setModelIds((previous) => {
      const next = new Set(previous);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  };

  // One gate for every dismissal: the header's close button, Cancel, the
  // backdrop and Escape all reach `Dialog`'s `onClose`.
  const requestClose = () => {
    if (saving) return;
    if (!isDirty) {
      onClose();
      return;
    }
    setConfirmDiscard(true);
  };

  const discard = () => {
    setConfirmDiscard(false);
    recorder.cancel();
    onClose();
  };

  const handleSubmit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const assigned = capableModels
        .map((model) => model.id)
        .filter((modelId) => modelIds.has(modelId));
      let saved: Voice;
      if (voice) {
        if (audio) {
          // Replace audio + transcript first, so the pair the model sees is
          // always consistent; then apply the rest of the metadata.
          await api.replaceVoiceReference(voice.id, {
            file: audio.file,
            referenceText: transcript.trim(),
          });
          saved = await api.updateVoice(voice.id, {
            display_name: displayName.trim(),
            description: description.trim(),
            model_ids: assigned,
          });
        } else {
          saved = await api.updateVoice(voice.id, {
            display_name: displayName.trim(),
            description: description.trim(),
            reference_text: transcript.trim(),
            model_ids: assigned,
          });
        }
      } else if (audio) {
        saved = await api.createVoice({
          displayName: displayName.trim(),
          description: description.trim() || undefined,
          referenceText: transcript.trim(),
          file: audio.file,
          modelIds: assigned,
        });
      } else {
        return;
      }
      onSaved(saved);
      baselineRef.current = null;
      onClose();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not save the voice.",
      );
    } finally {
      setSaving(false);
    }
  };

  const discardAudioCopy = audio
    ? `Your ${audioSource === "uploaded" ? "uploaded audio" : "recording"} (${formatSeconds(audio.seconds)})`
    : null;

  return (
    <>
      <Dialog
        description="A voice is a short reference recording plus the exact words spoken in it. Fields marked * are required."
        footer={
          <>
            <button
              className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
              onClick={requestClose}
              type="button"
            >
              Cancel
            </button>
            <button
              className="rounded-lg bg-[var(--amber)] px-4 py-1.5 text-xs font-semibold text-[var(--canvas)] transition-opacity disabled:opacity-50"
              disabled={!canSave}
              onClick={() => void handleSubmit()}
              type="button"
            >
              {saving ? "Saving…" : voice ? "Save voice" : "Add voice"}
            </button>
          </>
        }
        onClose={requestClose}
        open={open}
        size="lg"
        title={voice ? "Edit voice" : "Add a voice"}
      >
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs font-medium">
              <span className={REQUIRED_STAR}>Name</span>
              <input
                aria-required="true"
                className={inputClass}
                maxLength={80}
                onChange={(event) => setDisplayName(event.target.value)}
                value={displayName}
              />
              {nameTaken ? (
                <span className="mt-1 block text-[11px] text-[var(--rose)]">
                  Another voice already has this name.
                </span>
              ) : null}
            </label>
            <label className="block text-xs font-medium">
              Description{" "}
              <span className="font-normal opacity-60">(optional)</span>
              <input
                className={inputClass}
                maxLength={500}
                onChange={(event) => setDescription(event.target.value)}
                value={description}
              />
            </label>
          </div>

          <fieldset className="rounded-xl border border-[var(--line)] p-3">
            <legend className="px-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--ink-secondary)]">
              <span className={REQUIRED_STAR}>Reference audio</span>
            </legend>
            <p className="text-[11px] leading-relaxed text-[var(--ink-secondary)]">
              For the Qwen3-TTS models, about 30 seconds of clear, natural
              speech works best. {MIN_REFERENCE_SECONDS}–{MAX_REFERENCE_SECONDS}{" "}
              seconds is accepted.
            </p>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {recorder.status === "recording" ? (
                <>
                  <span
                    aria-live="polite"
                    className="flex items-center gap-2 text-xs font-medium text-[var(--rose)]"
                  >
                    <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--rose)]" />
                    Recording {formatSeconds(recorder.seconds)}
                  </span>
                  <button
                    className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold"
                    onClick={() => void recorder.stop()}
                    type="button"
                  >
                    Stop
                  </button>
                  <button
                    className="text-xs text-[var(--ink-secondary)] underline-offset-2 hover:underline"
                    onClick={recorder.cancel}
                    type="button"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-primary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)] disabled:opacity-50"
                  disabled={recorder.status === "requesting"}
                  onClick={() => void recorder.start()}
                  type="button"
                >
                  {recordButtonLabel(recorder.status, audio !== null)}
                </button>
              )}
              <button
                className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-primary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)] disabled:opacity-50"
                disabled={recorder.status === "requesting"}
                onClick={() => fileInputRef.current?.click()}
                type="button"
              >
                {audio ? "Choose another file" : "Upload audio"}
              </button>
              <input
                accept="audio/*,.wav"
                className="sr-only"
                onChange={(event) => void handleFile(event)}
                ref={fileInputRef}
                type="file"
              />
            </div>

            {recorder.status === "requesting" ? (
              <p
                className="mt-2 text-xs text-[var(--ink-secondary)]"
                role="status"
              >
                Waiting for the microphone permission prompt…
              </p>
            ) : null}
            {preparing ? (
              <p className="mt-2 text-xs text-[var(--ink-secondary)]">
                Preparing audio…
              </p>
            ) : null}
            {recorder.message ? (
              <p className="mt-2 text-xs text-[var(--rose)]" role="alert">
                {recorder.message}
              </p>
            ) : null}
            {audioError ? (
              <p className="mt-2 text-xs text-[var(--rose)]" role="alert">
                {audioError}
              </p>
            ) : null}

            {previewUrl && audio ? (
              <div className="mt-3 space-y-2">
                {/* biome-ignore lint/a11y/useMediaCaption: the exact transcript is displayed beside the player and is the caption */}
                <audio
                  aria-label="Reference audio preview"
                  className="w-full"
                  controls
                  src={previewUrl}
                />
                <p className="text-[11px] text-[var(--ink-secondary)]">
                  {formatSeconds(audio.seconds)} ·{" "}
                  {Math.ceil(audio.file.size / 1024)} KB · converted to mono PCM
                  WAV
                </p>
              </div>
            ) : voice && !audio ? (
              <p className="mt-2 text-[11px] text-[var(--ink-secondary)]">
                Current reference:{" "}
                {voice.reference_audio_seconds !== null
                  ? formatSeconds(voice.reference_audio_seconds)
                  : "unknown duration"}
                . Record or upload to replace it.
              </p>
            ) : null}
          </fieldset>

          <label className="block text-xs font-medium">
            <span className={REQUIRED_STAR}>Exact transcript</span>
            <textarea
              aria-describedby="voice-transcript-help"
              aria-required="true"
              className={`${inputClass} min-h-24`}
              maxLength={4000}
              onChange={(event) => setTranscript(event.target.value)}
              value={transcript}
            />
          </label>
          <p
            className="text-[11px] leading-relaxed text-[var(--ink-secondary)]"
            id="voice-transcript-help"
          >
            Type exactly what is said in the recording, including punctuation.
            The model is conditioned on this pairing, so wording matters.
          </p>

          <fieldset>
            <legend className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--ink-secondary)]">
              <span className={REQUIRED_STAR}>Assigned models</span>
            </legend>
            <p className="mt-1 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
              Jobs can only use this voice with the models you assign here.
            </p>
            <div className="mt-2 space-y-1.5">
              {capableModels.map((model) => (
                <label
                  className="flex items-center gap-2 rounded-lg border border-[var(--line)] px-2.5 py-1.5 text-xs"
                  key={model.id}
                >
                  <input
                    checked={modelIds.has(model.id)}
                    onChange={() => toggleModel(model.id)}
                    type="checkbox"
                  />
                  <span className="font-medium">{model.display_name}</span>
                  <span className="text-[var(--ink-secondary)]">
                    {model.size} · {model.precision}
                  </span>
                </label>
              ))}
            </div>
            {modelIds.size === 0 ? (
              <p className="mt-1 text-[11px] text-[var(--rose)]">
                Assign at least one model.
              </p>
            ) : null}
          </fieldset>

          {error ? (
            <p className="text-xs text-[var(--rose)]" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </Dialog>

      {confirmDiscard ? (
        <ConfirmDialog
          cancelLabel="Keep editing"
          confirmLabel="Discard"
          description={
            discardAudioCopy
              ? `${discardAudioCopy} and the rest of this form will be discarded. This cannot be undone.`
              : "The details you entered will be discarded. This cannot be undone."
          }
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={discard}
          title={voice ? "Discard your changes?" : "Discard this voice?"}
          tone="danger"
        />
      ) : null}
    </>
  );
}

function recordButtonLabel(status: RecorderStatus, hasAudio: boolean): string {
  if (hasAudio) return "Record again";
  if (status === "denied" || status === "error") return "Try again";
  return "Record with microphone";
}

/** Everything the listener can change, in a stable order. */
function formSignature(values: {
  name: string;
  description: string;
  transcript: string;
  modelIds: ReadonlySet<string>;
}): string {
  return JSON.stringify([
    values.name,
    values.description,
    values.transcript,
    [...values.modelIds].sort(),
  ]);
}

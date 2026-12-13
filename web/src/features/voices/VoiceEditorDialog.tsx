import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Dialog } from "../../components/dialog";
import { api } from "../../lib/api";
import {
  MAX_REFERENCE_SECONDS,
  MIN_REFERENCE_SECONDS,
  type PreparedReference,
  prepareReferenceAudio,
} from "../../lib/audio-wav";
import type { ModelDefinition, Voice } from "../../types/api";
import { useVoiceRecorder } from "./useVoiceRecorder";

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

const inputClass =
  "mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--ink-primary)] focus:border-[var(--amber)] focus:outline-none";

function formatSeconds(seconds: number): string {
  return `${seconds.toFixed(1)}s`;
}

/**
 * Create or edit one reference voice.
 *
 * The audio is always re-encoded to mono 24 kHz PCM WAV in the browser
 * (`lib/audio-wav`), whether it was recorded or uploaded, so the server only
 * ever validates one format.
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
  const [audioError, setAudioError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recorder = useVoiceRecorder();
  const preparedFromBlobRef = useRef<Blob | null>(null);

  const prepare = useCallback(async (source: Blob) => {
    setPreparing(true);
    setAudioError(null);
    try {
      setAudio(await prepareReferenceAudio(source));
    } catch (reason) {
      setAudio(null);
      setAudioError(
        reason instanceof Error ? reason.message : "Could not read that audio.",
      );
    } finally {
      setPreparing(false);
    }
  }, []);

  // Reset the form whenever the dialog opens or targets another voice.
  useEffect(() => {
    if (!open) return;
    setDisplayName(voice?.display_name ?? "");
    setDescription(voice?.description ?? "");
    setTranscript(voice?.reference_text ?? "");
    setModelIds(
      new Set(
        voice
          ? voice.compatible_model_ids
          : capableModels.map((model) => model.id),
      ),
    );
    setAudio(null);
    setAudioError(null);
    setError(null);
    setPreparing(false);
    preparedFromBlobRef.current = null;
    recorder.cancel();
  }, [open, voice, capableModels, recorder.cancel]);

  // A recording that stopped by itself (the 60s cap) still becomes the draft.
  const consumeRecording = recorder.consume;
  useEffect(() => {
    const blob = recorder.blob;
    if (!open || !blob || blob === preparedFromBlobRef.current) return;
    preparedFromBlobRef.current = blob;
    void prepare(blob);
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
    if (file) await prepare(file);
  };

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
      onClose();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not save the voice.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      description="A voice is a short reference recording plus the exact words spoken in it."
      footer={
        <>
          <button
            className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
            onClick={onClose}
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
      onClose={onClose}
      open={open}
      size="lg"
      title={voice ? "Edit voice" : "Add a voice"}
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs font-medium">
            Name
            <input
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
            Reference audio
          </legend>
          <p className="text-[11px] leading-relaxed text-[var(--ink-secondary)]">
            For the Qwen3-TTS models, about 30 seconds of clear, natural speech
            works best. {MIN_REFERENCE_SECONDS}–{MAX_REFERENCE_SECONDS} seconds
            is accepted.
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
                className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-primary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
                onClick={() => void recorder.start()}
                type="button"
              >
                {audio ? "Record again" : "Record with microphone"}
              </button>
            )}
            <button
              className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-primary)] transition-colors hover:border-[var(--amber)] hover:text-[var(--amber)]"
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
          Exact transcript
          <textarea
            aria-describedby="voice-transcript-help"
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
          Type exactly what is said in the recording, including punctuation. The
          model is conditioned on this pairing, so wording matters.
        </p>

        <fieldset>
          <legend className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--ink-secondary)]">
            Assigned models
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
  );
}

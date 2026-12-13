import { type FormEvent, useEffect, useState } from "react";

import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/dialog";
import { api } from "../../lib/api";
import type { Voice } from "../../types/api";

interface VoiceManagerDialogProps {
  open: boolean;
  onClose: () => void;
  onChanged: (voices: Voice[]) => void;
}

export function VoiceManagerDialog({
  open,
  onClose,
  onChanged,
}: VoiceManagerDialogProps) {
  const [voices, setVoices] = useState<Voice[]>([]);
  const [displayName, setDisplayName] = useState("");
  const [referenceText, setReferenceText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteCandidate, setDeleteCandidate] = useState<Voice | null>(null);

  useEffect(() => {
    if (!open) return;
    void api
      .listVoices()
      .then((next) => {
        setVoices(next);
        onChanged(next);
      })
      .catch((reason: unknown) => {
        setError(
          reason instanceof Error ? reason.message : "Could not load voices",
        );
      });
  }, [onChanged, open]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!file || !displayName.trim() || !referenceText.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await api.createVoice({
        displayName: displayName.trim(),
        referenceText: referenceText.trim(),
        file,
      });
      const next = await api.listVoices();
      setVoices(next);
      onChanged(next);
      setDisplayName("");
      setReferenceText("");
      setFile(null);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not save voice",
      );
    } finally {
      setSaving(false);
    }
  };

  const deleteVoice = async (voice: Voice) => {
    setDeleteCandidate(null);
    setError(null);
    try {
      await api.deleteVoice(voice.id);
      const next = voices.filter((item) => item.id !== voice.id);
      setVoices(next);
      onChanged(next);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not delete voice",
      );
    }
  };

  return (
    <Dialog
      description="Your reference audio and transcript are private to this account."
      onClose={onClose}
      open={open}
      size="lg"
      title="Manage voices"
    >
      <div className="space-y-5">
        <section aria-labelledby="my-voices-heading">
          <h3 className="text-sm font-semibold" id="my-voices-heading">
            My voices
          </h3>
          <div className="mt-2 space-y-2">
            {voices.filter((voice) => voice.kind === "custom").length ? (
              voices
                .filter((voice) => voice.kind === "custom")
                .map((voice) => (
                  <div
                    className="flex items-center justify-between rounded-lg border border-[var(--line)] px-3 py-2"
                    key={voice.id}
                  >
                    <span className="text-sm">{voice.display_name}</span>
                    <button
                      className="text-xs text-[var(--rose)]"
                      onClick={() => setDeleteCandidate(voice)}
                      type="button"
                    >
                      Delete
                    </button>
                  </div>
                ))
            ) : (
              <p className="text-sm text-[var(--ink-secondary)]">
                No custom voices yet.
              </p>
            )}
          </div>
        </section>

        <form
          className="space-y-3"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <h3 className="text-sm font-semibold">Add a custom voice</h3>
          <label className="block text-xs font-medium">
            Name
            <input
              className="mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2"
              maxLength={80}
              onChange={(event) => setDisplayName(event.target.value)}
              value={displayName}
            />
          </label>
          <label className="block text-xs font-medium">
            Reference WAV (3–60 seconds, up to 5 MiB)
            <input
              accept="audio/wav,.wav"
              className="mt-1 block w-full"
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
              type="file"
            />
          </label>
          <label className="block text-xs font-medium">
            Exact transcript
            <textarea
              className="mt-1 min-h-24 w-full rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3 py-2"
              maxLength={4000}
              onChange={(event) => setReferenceText(event.target.value)}
              value={referenceText}
            />
          </label>
          {error ? (
            <p className="text-sm text-[var(--rose)]" role="alert">
              {error}
            </p>
          ) : null}
          <button
            className="rounded-lg bg-[var(--amber)] px-4 py-2 text-sm font-semibold text-[var(--canvas)] disabled:opacity-50"
            disabled={
              saving || !file || !displayName.trim() || !referenceText.trim()
            }
            type="submit"
          >
            {saving ? "Saving…" : "Add voice"}
          </button>
        </form>
      </div>
      {deleteCandidate ? (
        <ConfirmDialog
          confirmLabel="Delete voice"
          description={`Delete “${deleteCandidate.display_name}”? This is only allowed when no job uses it.`}
          onCancel={() => setDeleteCandidate(null)}
          onConfirm={() => void deleteVoice(deleteCandidate)}
          title="Delete custom voice?"
          tone="danger"
        />
      ) : null}
    </Dialog>
  );
}

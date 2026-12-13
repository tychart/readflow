import { Dialog } from "../../components/dialog";
import type { Voice } from "../../types/api";
import { VoiceLibraryPanel } from "../voices/VoiceLibraryPanel";

interface VoiceManagerDialogProps {
  open: boolean;
  onClose: () => void;
  onChanged: (voices: Voice[]) => void;
}

/**
 * The create-job shortcut into voice management.
 *
 * The body is the same `VoiceLibraryPanel` the settings page renders, so a
 * voice added here behaves (and looks) exactly like one added there.
 */
export function VoiceManagerDialog({
  open,
  onClose,
  onChanged,
}: VoiceManagerDialogProps) {
  return (
    <Dialog
      description="Your reference audio and transcript are private to this account."
      onClose={onClose}
      open={open}
      size="lg"
      title="Manage voices"
    >
      {open ? <VoiceLibraryPanel onChanged={onChanged} /> : null}
    </Dialog>
  );
}

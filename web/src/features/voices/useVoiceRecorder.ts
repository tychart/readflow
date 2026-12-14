import { useCallback, useEffect, useRef, useState } from "react";

import { MAX_REFERENCE_SECONDS } from "../../lib/audio-wav";

export type RecorderStatus =
  | "idle"
  /** A `getUserMedia` call is in flight; the browser may be showing a prompt. */
  | "requesting"
  | "recording"
  | "unsupported"
  | "denied"
  | "error";

interface RecorderState {
  status: RecorderStatus;
  seconds: number;
  /** The last finished recording, until the editor consumes or discards it. */
  blob: Blob | null;
  message: string | null;
}

const INITIAL_STATE: RecorderState = {
  status: "idle",
  seconds: 0,
  blob: null,
  message: null,
};

const UPLOAD_SUGGESTION = "Upload a WAV instead.";
const UPLOAD_ADVICE = "or upload a WAV instead.";

function supportsRecording(): boolean {
  return (
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined"
  );
}

function unsupportedMessage(): string {
  // `mediaDevices` is absent on a plain-HTTP page as well as in a browser
  // without capture, and the two need different advice.
  if (
    typeof window !== "undefined" &&
    window.isSecureContext === false &&
    typeof navigator !== "undefined" &&
    !navigator.mediaDevices
  ) {
    return `Recording needs this page served over HTTPS. ${UPLOAD_SUGGESTION}`;
  }
  return `This browser cannot record audio. ${UPLOAD_SUGGESTION}`;
}

async function microphonePermissionState(): Promise<PermissionState | null> {
  try {
    const status = await navigator.permissions.query({
      name: "microphone" as PermissionName,
    });
    return status.state;
  } catch {
    // Safari and Firefox reject this query; the failure name alone still helps.
    return null;
  }
}

/**
 * Turn a `getUserMedia` rejection into advice that matches what the listener
 * can actually do next.
 *
 * The generic "access was refused" message was wrong for the common Android
 * case: the page asked, the operating system refused to *show* the prompt
 * (an app overlay or an unfocused window blocks it), so nothing was refused by
 * the listener and retrying is the right action.
 */
async function describeMicrophoneFailure(
  reason: unknown,
): Promise<{ status: RecorderStatus; message: string }> {
  const name = reason instanceof DOMException ? reason.name : "";
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError": {
      const state = await microphonePermissionState();
      if (state === "denied") {
        return {
          status: "denied",
          message:
            "This site is not allowed to use the microphone. Allow it in your browser's site settings, then try again.",
        };
      }
      return {
        status: "denied",
        message:
          "The microphone permission prompt was not completed. If no prompt appeared, close any floating bubbles or screen overlays, bring this tab to the front, then try again.",
      };
    }
    case "NotFoundError":
    case "DevicesNotFoundError":
      return {
        status: "error",
        message: `No microphone was found on this device. ${UPLOAD_SUGGESTION}`,
      };
    case "NotReadableError":
    case "TrackStartError":
      return {
        status: "error",
        message:
          "Another app is using the microphone. Close it, then try again.",
      };
    case "SecurityError":
      return {
        status: "error",
        message: `Recording needs this page served over HTTPS. ${UPLOAD_SUGGESTION}`,
      };
    case "NotSupportedError":
      // What a headless or capture-less build raises instead of prompting.
      return {
        status: "error",
        message: `This browser cannot record audio. ${UPLOAD_SUGGESTION}`,
      };
    case "AbortError":
      return {
        status: "error",
        message: "Recording stopped before it started. Try again.",
      };
    default:
      return {
        status: "error",
        message: `Could not start recording. Try again, ${UPLOAD_ADVICE}`,
      };
  }
}

/**
 * Microphone capture for a reference voice.
 *
 * The recorder produces whatever container the browser prefers; the editor
 * re-encodes it to WAV (`lib/audio-wav`), so this hook never has to care about
 * codecs. Recording stops by itself at the maximum reference length.
 *
 * One attempt owns the microphone at a time (`activeRef`). A second
 * `getUserMedia` while one is pending is what makes a browser report that it
 * "can't ask for permission", and it also used to leave a stream open when the
 * editor closed mid-request (`attemptRef` invalidates the late response).
 */
export function useVoiceRecorder() {
  const [state, setState] = useState<RecorderState>(INITIAL_STATE);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  const stopResolveRef = useRef<((blob: Blob | null) => void) | null>(null);
  /** An attempt or a live recorder owns the microphone. */
  const activeRef = useRef(false);
  /** Bumped by cancel/unmount, so a late `getUserMedia` result is dropped. */
  const attemptRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const releaseStream = useCallback(() => {
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
  }, []);

  const stop = useCallback((): Promise<Blob | null> => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") {
      return Promise.resolve(null);
    }
    return new Promise<Blob | null>((resolve) => {
      stopResolveRef.current = resolve;
      recorder.stop();
    });
  }, []);

  const start = useCallback(async () => {
    if (activeRef.current) return;
    if (!supportsRecording()) {
      setState({
        status: "unsupported",
        seconds: 0,
        blob: null,
        message: unsupportedMessage(),
      });
      return;
    }
    activeRef.current = true;
    const attempt = ++attemptRef.current;
    setState({ ...INITIAL_STATE, status: "requesting" });

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (reason) {
      activeRef.current = false;
      if (attempt !== attemptRef.current) return;
      const { status, message } = await describeMicrophoneFailure(reason);
      if (attempt !== attemptRef.current) return;
      setState({ status, seconds: 0, blob: null, message });
      return;
    }
    // The editor closed while the prompt was up: do not keep the microphone.
    if (attempt !== attemptRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    streamRef.current = stream;
    chunksRef.current = [];
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      recorder.start(250);
    } catch {
      // Constructing or starting the recorder can still fail on a browser
      // whose container support is missing, and it used to leave the stream
      // live and the UI stuck on "requesting".
      recorderRef.current = null;
      releaseStream();
      activeRef.current = false;
      setState({
        status: "error",
        seconds: 0,
        blob: null,
        message: `This browser could not start recording. ${UPLOAD_SUGGESTION}`,
      });
      return;
    }

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      const blob = new Blob(chunksRef.current, {
        type: recorder.mimeType || "audio/webm",
      });
      chunksRef.current = [];
      releaseStream();
      clearTimer();
      recorderRef.current = null;
      activeRef.current = false;
      // The auto-stop timer can land a tick after the cap, so the reported
      // length is clamped to what the server will accept.
      const seconds = Math.min(
        MAX_REFERENCE_SECONDS,
        (Date.now() - startedAtRef.current) / 1000,
      );
      setState({
        status: "idle",
        seconds,
        blob: blob.size > 0 ? blob : null,
        message:
          blob.size > 0
            ? null
            : `The recording came back empty. Try again, ${UPLOAD_ADVICE}`,
      });
      stopResolveRef.current?.(blob.size > 0 ? blob : null);
      stopResolveRef.current = null;
    };
    recorder.onerror = () => {
      releaseStream();
      clearTimer();
      recorderRef.current = null;
      activeRef.current = false;
      setState({
        status: "error",
        seconds: 0,
        blob: null,
        message: `Recording failed. Try again, ${UPLOAD_ADVICE}`,
      });
    };

    startedAtRef.current = Date.now();
    setState({ status: "recording", seconds: 0, blob: null, message: null });
    timerRef.current = setInterval(() => {
      const seconds = (Date.now() - startedAtRef.current) / 1000;
      setState((previous) =>
        previous.status === "recording" ? { ...previous, seconds } : previous,
      );
      if (seconds >= MAX_REFERENCE_SECONDS) {
        void stop();
      }
    }, 250);
  }, [clearTimer, releaseStream, stop]);

  const cancel = useCallback(() => {
    // Invalidate an in-flight `getUserMedia`: its late stream is stopped in
    // `start` instead of being attached to a closed editor.
    attemptRef.current += 1;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      // Detach the stop handler's result: a cancelled recording is discarded.
      recorder.onstop = null;
      recorder.stop();
    }
    releaseStream();
    clearTimer();
    recorderRef.current = null;
    chunksRef.current = [];
    stopResolveRef.current?.(null);
    stopResolveRef.current = null;
    activeRef.current = false;
    setState(INITIAL_STATE);
  }, [clearTimer, releaseStream]);

  // Leaving the editor must not leave the microphone open.
  useEffect(
    () => () => {
      attemptRef.current += 1;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.stop();
      }
      releaseStream();
      clearTimer();
    },
    [clearTimer, releaseStream],
  );

  const consume = useCallback(() => {
    setState((previous) => ({ ...previous, blob: null }));
  }, []);

  return { ...state, start, stop, cancel, consume };
}

import { useCallback, useEffect, useRef, useState } from "react";

import { MAX_REFERENCE_SECONDS } from "../../lib/audio-wav";

type RecorderStatus =
  | "idle"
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

function supportsRecording(): boolean {
  return (
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined"
  );
}

/**
 * Microphone capture for a reference voice.
 *
 * The recorder produces whatever container the browser prefers; the editor
 * re-encodes it to WAV (`lib/audio-wav`), so this hook never has to care about
 * codecs. Recording stops by itself at the maximum reference length.
 */
export function useVoiceRecorder() {
  const [state, setState] = useState<RecorderState>(INITIAL_STATE);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  const stopResolveRef = useRef<((blob: Blob | null) => void) | null>(null);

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
    if (!supportsRecording()) {
      setState({
        status: "unsupported",
        seconds: 0,
        blob: null,
        message: "This browser cannot record audio. Upload a WAV instead.",
      });
      return;
    }
    setState({ ...INITIAL_STATE, status: "requesting" });
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setState({
        status: "denied",
        seconds: 0,
        blob: null,
        message: "Microphone access was refused.",
      });
      return;
    }
    streamRef.current = stream;
    chunksRef.current = [];
    const recorder = new MediaRecorder(stream);
    recorderRef.current = recorder;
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
      const seconds = Math.min(
        MAX_REFERENCE_SECONDS,
        (Date.now() - startedAtRef.current) / 1000,
      );
      setState({
        status: "idle",
        seconds,
        blob: blob.size > 0 ? blob : null,
        message: null,
      });
      stopResolveRef.current?.(blob.size > 0 ? blob : null);
      stopResolveRef.current = null;
    };
    recorder.onerror = () => {
      releaseStream();
      clearTimer();
      recorderRef.current = null;
      setState({
        status: "error",
        seconds: 0,
        blob: null,
        message: "Recording failed. Try again or upload a WAV.",
      });
    };
    startedAtRef.current = Date.now();
    recorder.start(250);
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
    setState(INITIAL_STATE);
  }, [clearTimer, releaseStream]);

  // Leaving the editor must not leave the microphone open.
  useEffect(
    () => () => {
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

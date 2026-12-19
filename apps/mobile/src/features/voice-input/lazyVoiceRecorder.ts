import { msg } from "gt-react-native";

import { translatableError } from "@t3tools/client-runtime/errors";
import {
  throwIfVoiceTranscriptionAborted,
  type VoiceRecorder,
} from "@t3tools/client-runtime/voice-input";

type Subscription = { remove(): void };
type RecordingDestination = "local" | "environment" | "raw-audio";

export interface VoiceRecordingPcmChunk {
  readonly uri: string;
  readonly pcm: Uint8Array;
}

export interface VoiceRecordingInput {
  readonly uid: string;
  readonly name: string;
  readonly type: string;
}

export interface NativeVoiceRecorder<TStatus, TRecorderState> {
  readonly uri: string | null;
  prepareToRecordAsync(): Promise<void>;
  prepareToStreamPcmAsync?(): Promise<void>;
  prepareToRecordPcmAsync?(): Promise<void>;
  record(): void;
  stop(): Promise<void>;
  getStatus(): TRecorderState;
  addListener(
    eventName: "recordingStatusUpdate",
    listener: (status: TStatus) => void,
  ): Subscription;
  getAvailableInputs(): ReadonlyArray<VoiceRecordingInput>;
  setInput(uid: string): void | Promise<void>;
  cancelInputSelection?(): void;
  release(): void;
}

interface StreamingPcmVoiceRecorder<TStatus, TRecorderState> extends NativeVoiceRecorder<
  TStatus,
  TRecorderState
> {
  prepareToStreamPcmAsync(): Promise<void>;
  addListener(
    eventName: "recordingStatusUpdate",
    listener: (status: TStatus) => void,
  ): Subscription;
  addListener(
    eventName: "pcmChunk",
    listener: (chunk: VoiceRecordingPcmChunk) => void,
  ): Subscription;
}

function isStreamingPcmRecorder<TStatus, TRecorderState>(
  recorder: NativeVoiceRecorder<TStatus, TRecorderState>,
): recorder is StreamingPcmVoiceRecorder<TStatus, TRecorderState> {
  return typeof recorder.prepareToStreamPcmAsync === "function";
}

export interface LazyVoiceRecorder<TRecorderState> extends VoiceRecorder {
  getStatus(): TRecorderState | null;
  release(): void;
}

/** Construct lazily: cold startup blocks JS for tens of milliseconds and most composers never record. */
export function createLazyVoiceRecorder<TStatus, TRecorderState>(input: {
  readonly getDestination: () => RecordingDestination;
  readonly create: (
    destination: RecordingDestination,
  ) => NativeVoiceRecorder<TStatus, TRecorderState>;
  readonly onStatus: (status: TStatus) => void;
  readonly onPcmChunk?: (chunk: VoiceRecordingPcmChunk) => void;
  readonly shouldStreamPcm?: () => boolean;
  readonly onRecord?: (
    uri: string | null,
    destination: RecordingDestination | null,
    streamingPcm: boolean,
  ) => void;
  readonly selectInput?: (inputs: ReadonlyArray<VoiceRecordingInput>) => VoiceRecordingInput | null;
}): LazyVoiceRecorder<TRecorderState> {
  let recorder: NativeVoiceRecorder<TStatus, TRecorderState> | null = null;
  let destination: RecordingDestination | null = null;
  let statusSubscription: Subscription | null = null;
  let pcmSubscription: Subscription | null = null;
  let preparedForStreaming = false;
  let retired: NativeVoiceRecorder<TStatus, TRecorderState> | null = null;
  let retiredUri: string | null = null;
  let pending: Promise<unknown> = Promise.resolve();
  let abandonInputSelection: (() => void) | null = null;

  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending = Promise.allSettled([pending, promise]).then(() => undefined);
    return promise;
  };

  const release = () => {
    const released = recorder;
    if (!released) return;
    abandonInputSelection?.();
    recorder = null;
    statusSubscription?.remove();
    statusSubscription = null;
    pcmSubscription?.remove();
    pcmSubscription = null;
    preparedForStreaming = false;
    retired = released;
    void pending.then(() => {
      if (retired === released) {
        retiredUri = released.uri;
        retired = null;
      }
      released.release();
    });
  };

  return {
    get uri() {
      if (recorder) return recorder.uri;
      return retired ? retired.uri : retiredUri;
    },
    prepareToRecordAsync(signal) {
      const next = input.getDestination();
      if (next !== destination) release();
      if (!recorder) {
        recorder = input.create(next);
        destination = next;
        statusSubscription = recorder.addListener("recordingStatusUpdate", input.onStatus);
      }
      const prepared = recorder;
      const streamingRecorder =
        next === "raw-audio" &&
        isStreamingPcmRecorder(prepared) &&
        input.shouldStreamPcm?.() === true
          ? prepared
          : null;
      preparedForStreaming = streamingRecorder !== null;
      if (streamingRecorder && input.onPcmChunk) {
        if (!pcmSubscription) {
          pcmSubscription = streamingRecorder.addListener("pcmChunk", input.onPcmChunk);
        }
      } else if (pcmSubscription) {
        pcmSubscription.remove();
        pcmSubscription = null;
      }
      const preparePromise = streamingRecorder
        ? streamingRecorder.prepareToStreamPcmAsync()
        : next === "raw-audio" && typeof prepared.prepareToRecordPcmAsync === "function"
          ? prepared.prepareToRecordPcmAsync()
          : prepared.prepareToRecordAsync();
      return track(
        preparePromise.then(async () => {
          if (signal) throwIfVoiceTranscriptionAborted(signal);
          if (!input.selectInput) return;
          let selected: VoiceRecordingInput | null;
          try {
            selected = input.selectInput(prepared.getAvailableInputs());
          } catch {
            return;
          }
          if (!selected) return;
          const uid = selected.uid;
          // Expo never settles a canceled coroutine function's promise, so stop waiting on abort.
          const abandoned = Promise.withResolvers<void>();
          const abandon = () => {
            prepared.cancelInputSelection?.();
            abandoned.resolve();
          };
          signal?.addEventListener("abort", abandon, { once: true });
          abandonInputSelection = abandon;
          try {
            await Promise.race([
              new Promise<void>((resolve) => resolve(prepared.setInput(uid))).catch(() => {}),
              abandoned.promise,
            ]);
            if (signal) throwIfVoiceTranscriptionAborted(signal);
          } finally {
            signal?.removeEventListener("abort", abandon);
            if (abandonInputSelection === abandon) abandonInputSelection = null;
          }
        }),
      );
    },
    record() {
      if (!recorder) throw translatableError(msg("The voice recorder isn’t ready. Try again."));
      // Start native capture first so caption setup never delays mic start or leaks on failure.
      recorder.record();
      input.onRecord?.(recorder.uri, destination, preparedForStreaming);
    },
    stop() {
      return recorder ? track(recorder.stop()) : Promise.resolve();
    },
    getStatus() {
      return recorder ? recorder.getStatus() : null;
    },
    release,
  };
}

import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, type EnvironmentId } from "@t3tools/contracts";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
} from "@t3tools/client-runtime/voice-input";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { normalizeLocalVoiceCaption } from "./localVoiceCaptions";
import { runSpeech, voiceSpeechStatusAtom } from "./voiceDestination";

const MAX_BUFFERED_PCM_BYTES = 2 * 1024 * 1024;

export interface LiveVoiceCaptionHandle {
  readonly promise: Promise<string | null>;
  readonly cancel: () => void;
}

interface ActiveLiveVoiceCaptionStreamer {
  readonly uri: string;
  readonly feed: (pcm: Uint8Array) => void;
  readonly finish: () => LiveVoiceCaptionHandle;
  readonly cancel: () => void;
}

let activeStreamer: ActiveLiveVoiceCaptionStreamer | null = null;

export function canStreamVoiceCaptions(
  environmentId: EnvironmentId,
  prepared: PreparedConnection,
): boolean {
  const capabilities =
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
      .capabilities ?? prepared.descriptor?.capabilities;
  if (
    !capabilities?.voiceCaptions ||
    !capabilities.voiceCaptionText ||
    !capabilities.voiceTranscription ||
    !capabilities.voicePcm16
  ) {
    return false;
  }
  const cachedStatus = appAtomRegistry.get(voiceSpeechStatusAtom(environmentId));
  if (AsyncResult.isSuccess(cachedStatus)) {
    const status = cachedStatus.value;
    if (status && (!status.supported || status.state === "missing-model")) {
      return false;
    }
  }
  return true;
}

export function createLiveVoiceCaptionStreamer(input: {
  readonly uri: string;
  readonly getStreamUrl: (signal: AbortSignal) => Promise<string>;
  readonly canSend: () => boolean;
  readonly createSocket?: (url: string) => WebSocket;
}): ActiveLiveVoiceCaptionStreamer {
  const abortController = new AbortController();
  const deferred = Promise.withResolvers<string | null>();
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let stream: ReturnType<typeof openSpeechStream> | null = null;
  let finishing = false;
  let closed = false;

  const settle = (value: string | null) => {
    if (closed) return;
    closed = true;
    buffered = [];
    bufferedBytes = 0;
    deferred.resolve(value);
  };

  const cancel = () => {
    if (closed) return;
    settle(null);
    abortController.abort();
    stream?.cancel();
    stream = null;
  };

  const finishStream = (active: ReturnType<typeof openSpeechStream>) => {
    void active.finish().then(
      (text) => settle(normalizeLocalVoiceCaption(text)),
      () => settle(null),
    );
  };

  void input
    .getStreamUrl(abortController.signal)
    .then((url) => {
      if (closed || abortController.signal.aborted || !input.canSend()) {
        settle(null);
        return;
      }
      const opened = openSpeechStream({
        url,
        options: { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechRemoveFillerWords: false },
        audioEncoding: "pcm16",
        partialText: false,
        signal: abortController.signal,
        canSend: input.canSend,
        onText: () => {},
        onError: () => settle(null),
        ...(input.createSocket ? { createSocket: input.createSocket } : {}),
      });
      stream = opened;
      for (const chunk of buffered) {
        opened.feedPcm16(chunk);
      }
      buffered = [];
      bufferedBytes = 0;
      if (finishing) {
        finishStream(opened);
      }
    })
    .catch(() => settle(null));

  return {
    uri: input.uri,
    feed: (pcm) => {
      if (closed || finishing || pcm.byteLength === 0) return;
      if (stream) {
        stream.feedPcm16(pcm);
        return;
      }
      if (bufferedBytes + pcm.byteLength > MAX_BUFFERED_PCM_BYTES) {
        cancel();
        return;
      }
      buffered.push(pcm);
      bufferedBytes += pcm.byteLength;
    },
    finish: () => {
      if (!finishing) {
        finishing = true;
        if (stream && !closed) {
          finishStream(stream);
        }
      }
      return { promise: deferred.promise, cancel };
    },
    cancel,
  };
}

export function startActiveLiveVoiceCaption(input: {
  readonly uri: string;
  readonly environmentId: EnvironmentId;
  readonly prepared: PreparedConnection;
  readonly canSend: () => boolean;
}): void {
  cancelActiveLiveVoiceCaption();
  if (!canStreamVoiceCaptions(input.environmentId, input.prepared)) return;
  activeStreamer = createLiveVoiceCaptionStreamer({
    uri: input.uri,
    canSend: input.canSend,
    getStreamUrl: (signal) =>
      runSpeech(getEnvironmentSpeechStreamUrl(input.prepared), signal, input.canSend),
  });
}

export function feedActiveLiveVoiceCaption(uri: string, pcm: Uint8Array): void {
  if (activeStreamer?.uri !== uri) return;
  activeStreamer.feed(pcm);
}

export function finishActiveLiveVoiceCaption(uri: string): LiveVoiceCaptionHandle | null {
  if (activeStreamer?.uri !== uri) return null;
  const streamer = activeStreamer;
  activeStreamer = null;
  return streamer.finish();
}

export function cancelActiveLiveVoiceCaption(uri?: string): void {
  if (!activeStreamer) return;
  if (uri !== undefined && activeStreamer.uri !== uri) return;
  const streamer = activeStreamer;
  activeStreamer = null;
  streamer.cancel();
}

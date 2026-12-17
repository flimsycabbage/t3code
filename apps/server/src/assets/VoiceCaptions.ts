import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  VOICE_CAPTION_MAX_BYTES,
  VoiceCaptionError,
  type ChatAttachmentId,
  type TranscribeVoiceAttachmentInput,
  type VoiceCaptionState,
} from "@t3tools/contracts";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SpeechService from "../speech/SpeechService.ts";

export class VoiceCaptions extends Context.Service<
  VoiceCaptions,
  {
    readonly subscribe: (
      id: ChatAttachmentId,
    ) => Stream.Stream<VoiceCaptionState, VoiceCaptionError>;
    readonly transcribeMessage: (
      input: TranscribeVoiceAttachmentInput,
    ) => Effect.Effect<void, VoiceCaptionError>;
    readonly reclaim: (id: string) => Effect.Effect<void, VoiceCaptionError>;
  }
>()("t3/assets/VoiceCaptions") {}

// Only the recorder's canonical 44-byte header, never arbitrary RIFF chunks or codecs.
function recorderPcm(bytes: Uint8Array) {
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    wav.length <= 44 ||
    wav.length % 2 !== 0 ||
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString("latin1", 8, 16) !== "WAVEfmt " ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== 16000 ||
    wav.readUInt32LE(28) !== 32000 ||
    wav.readUInt16LE(32) !== 2 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString("latin1", 36, 40) !== "data" ||
    wav.readUInt32LE(40) !== wav.length - 44
  )
    return null;
  return bytes.subarray(44);
}

function captionText(raw: string) {
  const text = raw.trim();
  if (text === "no-speech") return "";
  if (Buffer.byteLength(text) <= VOICE_CAPTION_MAX_BYTES) return text;
  const bytes = new Uint8Array(VOICE_CAPTION_MAX_BYTES);
  const { read } = new TextEncoder().encodeInto(text, bytes);
  return text.slice(0, read).trimEnd();
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const speech = yield* SpeechService.SpeechService;
  const jobs = yield* Queue.unbounded<string>();
  const transient = new Map<string, "running" | "failed">();
  const listeners = new Map<string, Set<Queue.Enqueue<VoiceCaptionState, Cause.Done>>>();
  // Serialize snapshots with state changes and reclamation, never with inference.
  const locked = (yield* Semaphore.make(1)).withPermits(1);

  const publish = (id: string, state: VoiceCaptionState) => {
    if (state.status === "running" || state.status === "failed") transient.set(id, state.status);
    else transient.delete(id);
    const subscribers = listeners.get(id);
    if (!subscribers) return;
    for (const queue of subscribers) {
      Queue.offerUnsafe(queue, state);
      if (state.status === "ready") Queue.endUnsafe(queue);
    }
    if (state.status === "ready") listeners.delete(id);
  };

  const current = Effect.fn("VoiceCaptions.current")(function* (
    id: string,
  ): Effect.fn.Return<VoiceCaptionState, VoiceCaptionError> {
    const [row] = yield* sql<{
      text: string;
    }>`SELECT text FROM attachment_voice_captions WHERE attachment_id = ${id}`.pipe(
      Effect.mapError((cause) => new VoiceCaptionError({ operation: "read", cause })),
    );
    return row ? { status: "ready", text: row.text } : { status: transient.get(id) ?? "none" };
  });

  const subscribe: VoiceCaptions["Service"]["subscribe"] = (id) =>
    Stream.callback<VoiceCaptionState, VoiceCaptionError>((queue) =>
      locked(
        Effect.gen(function* () {
          const state = yield* current(id);
          Queue.offerUnsafe(queue, state);
          if (state.status === "ready") {
            Queue.endUnsafe(queue);
            return;
          }
          const subscribers =
            listeners.get(id) ?? new Set<Queue.Enqueue<VoiceCaptionState, Cause.Done>>();
          listeners.set(id, subscribers);
          subscribers.add(queue);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              subscribers.delete(queue);
              if (!subscribers.size) listeners.delete(id);
            }),
          );
        }),
      ),
    );

  const reclaim = Effect.fn("VoiceCaptions.reclaim")(function* (id: string) {
    yield* sql`DELETE FROM attachment_voice_captions WHERE attachment_id = ${id}`.pipe(
      Effect.mapError((cause) => new VoiceCaptionError({ operation: "reclaim", cause })),
    );
    publish(id, { status: "none" });
  }, locked);

  const recognize = Effect.fn("VoiceCaptions.recognize")(function* (id: string) {
    const path = resolveAttachmentPathById({ attachmentsDir, attachmentId: id });
    if (!path || (yield* fs.stat(path)).size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      return yield* new SpeechService.SpeechInvalidAudioError({
        byteLength: 0,
        message: "Recording unavailable or too large.",
      });
    }
    const wav = yield* fs.readFile(path);
    const pcm = recorderPcm(wav);
    if (!pcm)
      return yield* new SpeechService.SpeechInvalidAudioError({
        byteLength: wav.length,
        message: "Invalid recording format.",
      });
    return yield* speech
      .transcribe(
        pcm,
        { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechRemoveFillerWords: false },
        "pcm16",
      )
      .pipe(
        Effect.retry({
          while: (error) => error._tag === "SpeechBusyError",
          times: 30,
          schedule: Schedule.exponential("200 millis").pipe(
            Schedule.modifyDelay(({ duration }) =>
              Effect.succeed(Duration.min(duration, Duration.seconds(2))),
            ),
          ),
        }),
        Effect.map(captionText),
      );
  });

  const finish = Effect.fn("VoiceCaptions.finish")(function* (id: string, text: string) {
    // Deletion may reclaim the file while its samples are being recognized.
    if (transient.get(id) !== "running") return;
    if (!text) return publish(id, { status: "none" });
    yield* sql`INSERT OR IGNORE INTO attachment_voice_captions (attachment_id, text, created_at)
      VALUES (${id}, ${text}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
    publish(id, { status: "ready", text });
  }, locked);

  const processRecording = Effect.fn("VoiceCaptions.processRecording")(
    function* (id: string) {
      if (transient.get(id) !== "running") return;
      yield* finish(id, yield* recognize(id));
    },
    (effect, id) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () =>
            locked(
              Effect.sync(() => {
                if (transient.get(id) === "running") publish(id, { status: "failed" });
              }),
            ),
        ),
      ),
  );
  yield* Stream.fromQueue(jobs).pipe(Stream.runForEach(processRecording), Effect.forkScoped);

  const enqueue = Effect.fn("VoiceCaptions.enqueue")(function* (id: string, available: boolean) {
    const state = yield* current(id);
    if (state.status === "running" || state.status === "ready") return;
    if (!available) return publish(id, { status: "failed" });
    publish(id, { status: "running" });
    Queue.offerUnsafe(jobs, id);
  }, locked);

  const saveProvided = Effect.fn("VoiceCaptions.saveProvided")(function* (
    id: string,
    text: string,
  ) {
    const state = yield* current(id);
    if (state.status === "ready") return;
    const path = resolveAttachmentPathById({ attachmentsDir, attachmentId: id });
    if (
      !path ||
      !(yield* fs
        .exists(path)
        .pipe(Effect.mapError((cause) => new VoiceCaptionError({ operation: "request", cause }))))
    ) {
      return;
    }
    yield* sql`INSERT OR IGNORE INTO attachment_voice_captions (attachment_id, text, created_at)
      VALUES (${id}, ${text}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`.pipe(
      Effect.mapError((cause) => new VoiceCaptionError({ operation: "request", cause })),
    );
    publish(id, { status: "ready", text });
  }, locked);

  const transcribeMessage = Effect.fn("VoiceCaptions.transcribeMessage")(function* (
    input: TranscribeVoiceAttachmentInput,
  ) {
    const messages = yield* projections
      .getMessagesById(input.threadId, [input.messageId])
      .pipe(Effect.mapError((cause) => new VoiceCaptionError({ operation: "request", cause })));
    const message = messages.get(input.messageId);
    if (message?.role !== "user") return;
    const recordings = message.attachments.filter(
      (file) =>
        file.type === "file" &&
        (input.attachmentId === undefined || file.id === input.attachmentId) &&
        voiceMessageDuration(file) !== null,
    );
    if (!recordings.length) return;
    const provided = input.text === undefined ? "" : captionText(input.text);
    if (provided && recordings.length === 1) {
      yield* saveProvided(recordings[0]!.id, provided);
      return;
    }
    const status = yield* speech.status.pipe(
      Effect.mapError((cause) => new VoiceCaptionError({ operation: "request", cause })),
    );
    const available = status.supported && status.state !== "missing-model";
    if (!available && input.attachmentId === undefined) return;
    for (const recording of recordings) yield* enqueue(recording.id, available);
  });
  return VoiceCaptions.of({ subscribe, transcribeMessage, reclaim });
});

export const layer = Layer.effect(VoiceCaptions, make);

import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  truncateVoiceCaptionText,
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

const MAX_TRANSIENT_FAILED_ENTRIES = 256;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const speech = yield* SpeechService.SpeechService;
  const jobs = yield* Queue.unbounded<{ readonly id: string; readonly jobId: number }>();
  const transient = new Map<string, "running" | "failed">();
  const activeJobs = new Map<string, number>();
  let nextJobId = 0;
  const listeners = new Map<string, Set<Queue.Enqueue<VoiceCaptionState, Cause.Done>>>();
  // Serialize snapshots with state changes and reclamation, never with inference.
  const locked = (yield* Semaphore.make(1)).withPermits(1);

  const pruneFailedEntries = () => {
    let failedCount = 0;
    for (const status of transient.values()) {
      if (status === "failed") failedCount += 1;
    }
    if (failedCount <= MAX_TRANSIENT_FAILED_ENTRIES) return;
    for (const [key, status] of transient) {
      if (status === "failed" && !listeners.has(key)) {
        transient.delete(key);
        failedCount -= 1;
        if (failedCount <= MAX_TRANSIENT_FAILED_ENTRIES) return;
      }
    }
  };

  const publish = (id: string, state: VoiceCaptionState) => {
    if (state.status === "running" || state.status === "failed") {
      // Refresh insertion order so failed eviction drops the oldest failures first.
      transient.delete(id);
      transient.set(id, state.status);
      if (state.status === "failed") pruneFailedEntries();
    } else {
      transient.delete(id);
    }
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
              if (subscribers.size === 0 && listeners.get(id) === subscribers) {
                listeners.delete(id);
              }
            }),
          );
        }),
      ),
    );

  const reclaim = Effect.fn("VoiceCaptions.reclaim")(function* (id: string) {
    yield* sql`DELETE FROM attachment_voice_captions WHERE attachment_id = ${id}`.pipe(
      Effect.mapError((cause) => new VoiceCaptionError({ operation: "reclaim", cause })),
    );
    activeJobs.delete(id);
    publish(id, { status: "none" });
  }, locked);

  const recognize = Effect.fn("VoiceCaptions.recognize")(function* (id: string, jobId: number) {
    if (activeJobs.get(id) !== jobId) return "";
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
    return yield* Effect.suspend(() =>
      // Re-check ownership before every attempt so jobs superseded during backoff skip inference.
      activeJobs.get(id) !== jobId
        ? Effect.succeed("")
        : speech.transcribe(
            pcm,
            { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechRemoveFillerWords: false },
            "pcm16",
            true,
          ),
    ).pipe(
      Effect.retry({
        while: (error) => error._tag === "SpeechBusyError" && activeJobs.get(id) === jobId,
        times: 150,
        schedule: Schedule.exponential("200 millis").pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Duration.min(duration, Duration.seconds(2))),
          ),
        ),
      }),
      Effect.map(truncateVoiceCaptionText),
    );
  });

  const finish = Effect.fn("VoiceCaptions.finish")(function* (
    id: string,
    jobId: number,
    text: string,
  ) {
    // Deletion or a client-provided caption may supersede this job while recognition ran.
    if (activeJobs.get(id) !== jobId) return;
    if (!text) {
      activeJobs.delete(id);
      return publish(id, { status: "none" });
    }
    yield* sql`INSERT OR IGNORE INTO attachment_voice_captions (attachment_id, text, created_at)
      VALUES (${id}, ${text}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
    activeJobs.delete(id);
    publish(id, { status: "ready", text });
  }, locked);

  const processRecording = Effect.fn("VoiceCaptions.processRecording")(
    function* (job: { readonly id: string; readonly jobId: number }) {
      if (activeJobs.get(job.id) !== job.jobId) return;
      yield* finish(job.id, job.jobId, yield* recognize(job.id, job.jobId));
    },
    (effect, job) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () =>
            locked(
              Effect.sync(() => {
                if (activeJobs.get(job.id) === job.jobId) {
                  activeJobs.delete(job.id);
                  publish(job.id, { status: "failed" });
                }
              }),
            ),
        ),
      ),
  );
  yield* Stream.fromQueue(jobs).pipe(Stream.runForEach(processRecording), Effect.forkScoped);

  const enqueue = Effect.fn("VoiceCaptions.enqueue")(function* (id: string, available: boolean) {
    const state = yield* current(id);
    if (state.status === "running" || state.status === "ready") return;
    const path = resolveAttachmentPathById({ attachmentsDir, attachmentId: id });
    if (
      !path ||
      !(yield* fs
        .exists(path)
        .pipe(Effect.mapError((cause) => new VoiceCaptionError({ operation: "request", cause }))))
    ) {
      return;
    }
    if (!available) return publish(id, { status: "failed" });
    const jobId = ++nextJobId;
    activeJobs.set(id, jobId);
    publish(id, { status: "running" });
    Queue.offerUnsafe(jobs, { id, jobId });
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
    activeJobs.delete(id);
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
        (input.attachmentName === undefined || file.name === input.attachmentName) &&
        (input.attachmentSizeBytes === undefined || file.sizeBytes === input.attachmentSizeBytes) &&
        voiceMessageDuration(file) !== null,
    );
    if (!recordings.length) return;
    const provided = input.text === undefined ? "" : truncateVoiceCaptionText(input.text);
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

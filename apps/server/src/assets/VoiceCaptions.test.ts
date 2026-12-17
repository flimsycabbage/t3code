import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  MessageId,
  ThreadId,
  type ChatAttachment,
  type VoiceCaptionState,
} from "@t3tools/contracts";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SpeechService from "../speech/SpeechService.ts";
import * as VoiceCaptions from "./VoiceCaptions.ts";

type SpeechStatus = Effect.Success<SpeechService.SpeechService["Service"]["status"]>;

const readyStatus = {
  supported: true,
  state: "ready",
} as unknown as SpeechStatus;

const missingModelStatus = {
  supported: true,
  state: "missing-model",
} as unknown as SpeechStatus;

const sampleWav = encodeSpeechWav({ s16le: new Uint8Array(640) });

function makeHarness(options: {
  readonly status?: () => SpeechStatus;
  readonly transcribe: () => Effect.Effect<string, SpeechService.SpeechError>;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-captions-" });

    const messages = new Map<
      string,
      { readonly role: "user" | "assistant"; readonly attachments: ReadonlyArray<ChatAttachment> }
    >();

    const projections = ProjectionStore.ProjectionStoreV2.of({
      getMessagesById: (_threadId: ThreadId, ids: ReadonlyArray<MessageId>) =>
        Effect.succeed(
          new Map(
            ids.flatMap((id: MessageId) => {
              const entry = messages.get(id);
              return entry ? [[id, entry] as const] : [];
            }),
          ) as never,
        ),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

    const speech = SpeechService.SpeechService.of({
      status: Effect.sync(options.status ?? (() => readyStatus)),
      transcribe: () => options.transcribe(),
    } as unknown as SpeechService.SpeechService["Service"]);

    const layer = VoiceCaptions.layer.pipe(
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerConfig.layerTest(stateDir, stateDir)),
      Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
      Layer.provide(Layer.succeed(SpeechService.SpeechService, speech)),
      Layer.provide(NodeServices.layer),
    );

    const ctx = yield* Layer.build(layer);
    const captions = ctx.mapUnsafe.get(
      VoiceCaptions.VoiceCaptions.key,
    ) as VoiceCaptions.VoiceCaptions["Service"];
    const sql = ctx.mapUnsafe.get(SqlClient.SqlClient.key) as SqlClient.SqlClient;
    const { attachmentsDir } = ctx.mapUnsafe.get(
      ServerConfig.ServerConfig.key,
    ) as ServerConfig.ServerConfig["Service"];
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });

    const addRecording = Effect.fn("addRecording")(function* (
      threadId: ThreadId,
      messageId: MessageId,
      wav: Uint8Array = sampleWav,
      name = "recording-1797361807865.wav",
      append = false,
    ) {
      const id = ChatAttachmentId.make(createAttachmentId(threadId, ".wav")!);
      yield* fs.writeFile(path.join(attachmentsDir, `${id}.wav`), wav);
      const attachment: ChatAttachment = {
        type: "file",
        id,
        name,
        mimeType: "audio/wav",
        sizeBytes: wav.byteLength,
      };
      const existing = append ? (messages.get(messageId)?.attachments ?? []) : [];
      messages.set(messageId, { role: "user", attachments: [...existing, attachment] });
      return id;
    });

    const subscribeToQueue = (id: ChatAttachmentId) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<VoiceCaptionState>();
        const fiber = yield* captions.subscribe(id).pipe(
          Stream.runForEach((state) => Queue.offer(events, state)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(events);
        return { events, fiber, initial };
      });

    return { captions, sql, addRecording, subscribeToQueue };
  });
}

it.effect("returns immediately and streams none -> running -> ready into SQLite", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<string>();
      const harness = yield* makeHarness({
        transcribe: () => Deferred.await(gate),
      });
      const threadId = ThreadId.make("thread-1");
      const messageId = MessageId.make("msg-1");
      const id = yield* harness.addRecording(threadId, messageId);
      const sub = yield* harness.subscribeToQueue(id);
      assert.deepStrictEqual(sub.initial, { status: "none" });

      yield* harness.captions.transcribeMessage({ threadId, messageId });
      assert.deepStrictEqual(yield* Queue.take(sub.events), { status: "running" });

      yield* Deferred.succeed(gate, "  Hello from the PC  ");
      assert.deepStrictEqual(yield* Queue.take(sub.events), {
        status: "ready",
        text: "Hello from the PC",
      });

      const lateSub = yield* harness.subscribeToQueue(id);
      assert.deepStrictEqual(lateSub.initial, { status: "ready", text: "Hello from the PC" });
      // Ready captions are immutable, so both live and late streams end without client cancel.
      yield* Fiber.join(sub.fiber);
      yield* Fiber.join(lateSub.fiber);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("retries SpeechBusyError and turns silence back into none without persisting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let attempts = 0;
      const harness = yield* makeHarness({
        transcribe: () =>
          Effect.suspend(() => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.fail(new SpeechService.SpeechBusyError({ operation: "transcribe" }));
            }
            return Effect.succeed("   ");
          }),
      });
      const threadId = ThreadId.make("thread-2");
      const messageId = MessageId.make("msg-2");
      const id = yield* harness.addRecording(threadId, messageId);
      const sub = yield* harness.subscribeToQueue(id);
      assert.deepStrictEqual(sub.initial, { status: "none" });

      yield* harness.captions.transcribeMessage({ threadId, messageId });
      assert.deepStrictEqual(yield* Queue.take(sub.events), { status: "running" });
      assert.deepStrictEqual(yield* Queue.take(sub.events), { status: "none" });
      assert.strictEqual(attempts, 2);

      const rows = yield* harness.sql<{ text: string }>`
        SELECT text FROM attachment_voice_captions WHERE attachment_id = ${id}
      `;
      assert.strictEqual(rows.length, 0);
      yield* Fiber.interrupt(sub.fiber);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("stays silent when no model is installed on auto request, and allows manual retry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let currentStatus = missingModelStatus;
      const harness = yield* makeHarness({
        status: () => currentStatus,
        transcribe: () => Effect.succeed("Transcribed after download"),
      });
      const threadId = ThreadId.make("thread-3");
      const messageId = MessageId.make("msg-3");
      const id = yield* harness.addRecording(threadId, messageId);
      const sub = yield* harness.subscribeToQueue(id);
      assert.deepStrictEqual(sub.initial, { status: "none" });

      // Automatic post-send trigger silently skips when no local model is ready.
      yield* harness.captions.transcribeMessage({ threadId, messageId });
      // Explicit retry with attachmentId surfaces failed when still missing a model.
      yield* harness.captions.transcribeMessage({ threadId, messageId, attachmentId: id });
      assert.deepStrictEqual(yield* Queue.take(sub.events), { status: "failed" });

      // Once a model is ready, retrying succeeds.
      currentStatus = readyStatus;
      yield* harness.captions.transcribeMessage({ threadId, messageId, attachmentId: id });
      assert.deepStrictEqual(yield* Queue.take(sub.events), { status: "running" });
      assert.deepStrictEqual(yield* Queue.take(sub.events), {
        status: "ready",
        text: "Transcribed after download",
      });
      yield* Fiber.interrupt(sub.fiber);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reclaim removes saved captions and prevents in-flight recognition from writing zombies",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<string>();
        const harness = yield* makeHarness({
          transcribe: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        });
        const threadId = ThreadId.make("thread-4");
        const messageId = MessageId.make("msg-4");
        const id = yield* harness.addRecording(threadId, messageId);
        const sub = yield* harness.subscribeToQueue(id);
        assert.deepStrictEqual(sub.initial, { status: "none" });

        yield* harness.captions.transcribeMessage({ threadId, messageId });
        assert.deepStrictEqual(yield* Queue.take(sub.events), { status: "running" });
        yield* Deferred.await(started);

        // Reclaim while recognition is still in flight.
        yield* harness.captions.reclaim(id);
        assert.deepStrictEqual(yield* Queue.take(sub.events), { status: "none" });

        // Resolving recognition afterwards must not insert a zombie row.
        yield* Deferred.succeed(finish, "Late zombie transcript");
        // Flush queue with a second completed message so we know the first worker finished without sleeping.
        const id2 = yield* harness.addRecording(threadId, MessageId.make("msg-5"));
        const sub2 = yield* harness.subscribeToQueue(id2);
        yield* harness.captions.transcribeMessage({ threadId, messageId: MessageId.make("msg-5") });
        assert.deepStrictEqual(yield* Queue.take(sub2.events), { status: "running" });
        assert.deepStrictEqual(yield* Queue.take(sub2.events), {
          status: "ready",
          text: "Late zombie transcript",
        });

        const rows = yield* harness.sql<{ text: string }>`
        SELECT text FROM attachment_voice_captions WHERE attachment_id = ${id}
      `;
        assert.strictEqual(rows.length, 0);

        // Reclaim on a saved caption deletes the row so later subscribers see none.
        yield* Fiber.join(sub2.fiber);
        yield* harness.captions.reclaim(id2);
        const afterReclaim = yield* harness.subscribeToQueue(id2);
        assert.deepStrictEqual(afterReclaim.initial, { status: "none" });
        const rows2 = yield* harness.sql<{ text: string }>`
        SELECT text FROM attachment_voice_captions WHERE attachment_id = ${id2}
      `;
        assert.strictEqual(rows2.length, 0);

        yield* Fiber.interrupt(sub.fiber);
        yield* Fiber.interrupt(afterReclaim.fiber);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "persists client-supplied caption text immediately without batch inference and falls back when empty",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let transcribeCalls = 0;
        const harness = yield* makeHarness({
          transcribe: () =>
            Effect.sync(() => {
              transcribeCalls += 1;
              return "Fallback transcript";
            }),
        });
        const threadId = ThreadId.make("thread-6");
        const messageId = MessageId.make("msg-6");
        const id = yield* harness.addRecording(threadId, messageId);
        const sub = yield* harness.subscribeToQueue(id);
        assert.deepStrictEqual(sub.initial, { status: "none" });

        yield* harness.captions.transcribeMessage({
          threadId,
          messageId,
          text: "  Streamed during recording  ",
        });
        assert.deepStrictEqual(yield* Queue.take(sub.events), {
          status: "ready",
          text: "Streamed during recording",
        });
        assert.strictEqual(transcribeCalls, 0);
        yield* Fiber.join(sub.fiber);

        const lateSub = yield* harness.subscribeToQueue(id);
        assert.deepStrictEqual(lateSub.initial, {
          status: "ready",
          text: "Streamed during recording",
        });
        yield* Fiber.join(lateSub.fiber);

        // Blank or sentinel client text falls back to batch transcription.
        const fallbackMessageId = MessageId.make("msg-7");
        const fallbackId = yield* harness.addRecording(threadId, fallbackMessageId);
        const fallbackSub = yield* harness.subscribeToQueue(fallbackId);
        yield* harness.captions.transcribeMessage({
          threadId,
          messageId: fallbackMessageId,
          text: "no-speech",
        });
        assert.deepStrictEqual(yield* Queue.take(fallbackSub.events), { status: "running" });
        assert.deepStrictEqual(yield* Queue.take(fallbackSub.events), {
          status: "ready",
          text: "Fallback transcript",
        });
        assert.strictEqual(transcribeCalls, 1);
        yield* Fiber.join(fallbackSub.fiber);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "guards job identity across reclaim and preserves replacement subscribers when old streams finalize",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let calls = 0;
        const firstStarted = yield* Deferred.make<void>();
        const firstFinish = yield* Deferred.make<string>();
        const secondFinish = yield* Deferred.make<string>();
        const harness = yield* makeHarness({
          transcribe: () =>
            Effect.suspend(() => {
              calls += 1;
              if (calls === 1) {
                return Deferred.succeed(firstStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(firstFinish)),
                );
              }
              return Deferred.await(secondFinish);
            }),
        });
        const threadId = ThreadId.make("thread-race");
        const messageId = MessageId.make("msg-race");
        const id = yield* harness.addRecording(threadId, messageId);
        const sub1 = yield* harness.subscribeToQueue(id);
        assert.deepStrictEqual(sub1.initial, { status: "none" });

        // First job starts, then gets reclaimed and a second job starts for the same id.
        yield* harness.captions.transcribeMessage({ threadId, messageId });
        assert.deepStrictEqual(yield* Queue.take(sub1.events), { status: "running" });
        yield* Deferred.await(firstStarted);

        yield* harness.captions.reclaim(id);
        assert.deepStrictEqual(yield* Queue.take(sub1.events), { status: "none" });

        yield* harness.captions.transcribeMessage({ threadId, messageId });
        assert.deepStrictEqual(yield* Queue.take(sub1.events), { status: "running" });

        // Stale first recognition finishing must NOT write or complete the newer job.
        yield* Deferred.succeed(firstFinish, "Stale transcript");
        yield* Deferred.succeed(secondFinish, "Fresh transcript");
        assert.deepStrictEqual(yield* Queue.take(sub1.events), {
          status: "ready",
          text: "Fresh transcript",
        });

        // Reclaim and open a replacement subscriber before sub1's fiber finishes joining.
        yield* harness.captions.reclaim(id);
        const sub2 = yield* harness.subscribeToQueue(id);
        assert.deepStrictEqual(sub2.initial, { status: "none" });
        yield* Fiber.join(sub1.fiber);

        // Replacement subscriber must still receive updates after sub1's finalizer ran.
        yield* harness.captions.transcribeMessage({
          threadId,
          messageId,
          text: "Replacement update",
        });
        assert.deepStrictEqual(yield* Queue.take(sub2.events), {
          status: "ready",
          text: "Replacement update",
        });
        yield* Fiber.join(sub2.fiber);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "recovers from SQLite write failures and scopes attachmentName/sizeBytes requests precisely",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          transcribe: () => Effect.succeed("Recovered transcript"),
        });
        const threadId = ThreadId.make("thread-sql");
        const messageId = MessageId.make("msg-sql");
        const firstId = yield* harness.addRecording(
          threadId,
          messageId,
          sampleWav,
          "recording-1797361807001.wav",
        );
        const sub1 = yield* harness.subscribeToQueue(firstId);
        assert.deepStrictEqual(sub1.initial, { status: "none" });

        // Force a SQLite INSERT failure once via a temporary trigger.
        yield* harness.sql`
          CREATE TEMP TRIGGER fail_caption_insert
          BEFORE INSERT ON attachment_voice_captions
          BEGIN
            SELECT RAISE(ABORT, 'disk full');
          END
        `;
        yield* harness.captions.transcribeMessage({ threadId, messageId });
        assert.deepStrictEqual(yield* Queue.take(sub1.events), { status: "running" });
        assert.deepStrictEqual(yield* Queue.take(sub1.events), { status: "failed" });

        // Dropping the trigger lets retry recover instead of stranding in "running".
        yield* harness.sql`DROP TRIGGER temp.fail_caption_insert`;
        yield* harness.captions.transcribeMessage({ threadId, messageId, attachmentId: firstId });
        assert.deepStrictEqual(yield* Queue.take(sub1.events), { status: "running" });
        assert.deepStrictEqual(yield* Queue.take(sub1.events), {
          status: "ready",
          text: "Recovered transcript",
        });
        yield* Fiber.join(sub1.fiber);

        // Second recording appended on edit: scoped request targets only the second recording.
        const secondWav = encodeSpeechWav({ s16le: new Uint8Array(960) });
        const secondId = yield* harness.addRecording(
          threadId,
          messageId,
          secondWav,
          "recording-1797361807002.wav",
          true,
        );
        const sub2 = yield* harness.subscribeToQueue(secondId);
        assert.deepStrictEqual(sub2.initial, { status: "none" });

        // A stale late caption referencing a replaced recording name/size is ignored.
        yield* harness.captions.transcribeMessage({
          threadId,
          messageId,
          attachmentName: "recording-1797361807999.wav",
          attachmentSizeBytes: secondWav.byteLength,
          text: "Wrong recording caption",
        });
        // Matching name + sizeBytes writes directly to the targeted second recording even with two attachments.
        yield* harness.captions.transcribeMessage({
          threadId,
          messageId,
          attachmentName: "recording-1797361807002.wav",
          attachmentSizeBytes: secondWav.byteLength,
          text: "Second recording caption",
        });
        assert.deepStrictEqual(yield* Queue.take(sub2.events), {
          status: "ready",
          text: "Second recording caption",
        });
        yield* Fiber.join(sub2.fiber);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

import * as Schema from "effect/Schema";
import { MessageId, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";

const VOICE_CAPTION_MAX_BYTES = 32 * 1024;
const encoder = new TextEncoder();

export function truncateVoiceCaptionText(raw: string): string {
  const text = raw.trim();
  if (!text || text === "no-speech") return "";
  if (text.length * 3 <= VOICE_CAPTION_MAX_BYTES) return text;
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.codePointAt(end)!;
    const step = code > 0xffff ? 2 : 1;
    const utf8Bytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + utf8Bytes > VOICE_CAPTION_MAX_BYTES) break;
    bytes += utf8Bytes;
    end += step;
  }
  return end === text.length ? text : text.slice(0, end).trimEnd();
}

const VoiceCaptionText = Schema.String.check(
  Schema.isMaxLength(VOICE_CAPTION_MAX_BYTES),
  Schema.makeFilter((text) => encoder.encode(text).byteLength <= VOICE_CAPTION_MAX_BYTES),
);

export const VoiceCaptionState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("none") }),
  Schema.Struct({ status: Schema.Literal("running") }),
  Schema.Struct({ status: Schema.Literal("failed") }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    text: VoiceCaptionText,
  }),
]);
export type VoiceCaptionState = typeof VoiceCaptionState.Type;

export const TranscribeVoiceAttachmentInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: Schema.optionalKey(ChatAttachmentId),
  attachmentName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  attachmentSizeBytes: Schema.optionalKey(NonNegativeInt),
  /** Transcript of audio the client streamed while recording; absent asks the server to transcribe. */
  text: Schema.optionalKey(VoiceCaptionText),
});
export type TranscribeVoiceAttachmentInput = typeof TranscribeVoiceAttachmentInput.Type;

export const SubscribeVoiceCaptionInput = Schema.Struct({ attachmentId: ChatAttachmentId });
export type SubscribeVoiceCaptionInput = typeof SubscribeVoiceCaptionInput.Type;

export class VoiceCaptionError extends Schema.TaggedError<VoiceCaptionError>()(
  "VoiceCaptionError",
  {
    operation: Schema.Literals(["read", "request", "reclaim"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Voice caption ${this.operation} failed.`;
  }
}

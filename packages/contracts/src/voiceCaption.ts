import * as Schema from "effect/Schema";
import { MessageId, ThreadId } from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";

export const VOICE_CAPTION_MAX_BYTES = 32 * 1024;
const encoder = new TextEncoder();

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

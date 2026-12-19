import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS, type EnvironmentId } from "@t3tools/contracts";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { getMessages, msg } from "gt-react-native";

import {
  createComposerAttachmentFromWriter,
  createGeneratedComposerAttachment,
  removePersistedComposerAttachmentFile,
  type DraftComposerFileAttachment,
} from "../../lib/composerImages";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import { appendComposerDraftAttachments } from "../../state/use-composer-drafts";
import { finishActiveLiveVoiceCaption } from "./liveVoiceCaption";
import { registerLiveVoiceCaption } from "./localVoiceCaptions";
import {
  decodeRecording,
  encodeRecordingToWavFile,
  hasNativeWavFileEncoder,
} from "./voiceDestination";

function nativeErrorCode(error: unknown): string | null {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string"
    ? (error as { readonly code: string }).code
    : null;
}

export async function attachVoiceRecording(input: {
  readonly environmentId: EnvironmentId;
  readonly draftKey: string;
  readonly uri: string;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly readExistingCount: () => number | null;
}) {
  const operation = startComposerDraftOperation(input.draftKey);
  const cancelled = () => input.signal.aborted || operation.signal.aborted;
  const name = `recording-${Date.now()}.wav`;
  let liveCaption = finishActiveLiveVoiceCaption(input.uri);
  let attached = false;
  try {
    const maxBytes = clampFileAttachmentUploadBytes(input.maxBytes);
    let attachment: DraftComposerFileAttachment;
    try {
      if (hasNativeWavFileEncoder) {
        attachment = await createComposerAttachmentFromWriter({
          name,
          mimeType: "audio/wav",
          write: (destinationUri) => encodeRecordingToWavFile(input.uri, destinationUri, maxBytes)!,
        });
      } else {
        const pcm = await decodeRecording(input.uri);
        if (cancelled()) return "cancelled" as const;
        if (!pcm.length || pcm.length % 2) {
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
          });
        }
        const contents = encodeSpeechWav({ s16le: pcm });
        if (contents.byteLength > maxBytes) {
          const m = await getMessages();
          throw new VoiceTranscriptionError({
            code: "unavailable",
            message: fileAttachmentTooLargeMessage(m(msg("Audio")), maxBytes, m),
          });
        }
        attachment = await createGeneratedComposerAttachment({
          contents,
          name,
          mimeType: "audio/wav",
          maxBytes,
        });
      }
    } catch (error) {
      const code = nativeErrorCode(error);
      if (code === "audio-too-large") {
        const m = await getMessages();
        throw new VoiceTranscriptionError({
          code: "unavailable",
          message: fileAttachmentTooLargeMessage(m(msg("Audio")), maxBytes, m),
        });
      }
      if (code === "incomplete-audio") {
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
        });
      }
      throw error;
    }
    // Reject partial live streams (dropped native channel/bridge chunks) so batch recovers full WAV.
    if (liveCaption && liveCaption.fedBytes !== attachment.sizeBytes - 44) {
      liveCaption.cancel();
      liveCaption = null;
    }
    const existingCount = input.readExistingCount();
    if (cancelled() || existingCount === null) {
      await removePersistedComposerAttachmentFile(attachment.fileUri);
      return "cancelled" as const;
    }
    const rejected = appendComposerDraftAttachments(input.draftKey, [attachment], {
      maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - existingCount,
    });
    if (rejected) {
      await removePersistedComposerAttachmentFile(attachment.fileUri);
      throw new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
        ),
      });
    }
    if (liveCaption) {
      registerLiveVoiceCaption(
        input.environmentId,
        attachment.name,
        attachment.sizeBytes,
        liveCaption.promise,
      );
    }
    attached = true;
  } finally {
    if (!attached && liveCaption) {
      liveCaption.cancel();
    }
    operation.finish();
  }
}

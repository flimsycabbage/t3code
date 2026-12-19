import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type TranscribeVoiceAttachmentInput,
} from "@t3tools/contracts";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { shouldTranscribeRecordings } from "../speech/voiceConsent";
import { environmentServerConfigsAtom } from "./server";
import { readEnvironmentScope } from "./session";
import { createAttachmentEnvironmentAtoms } from "@t3tools/client-runtime/state/attachments";

import { connectionAtomRuntime } from "../connection/runtime";

export const attachmentEnvironment = createAttachmentEnvironmentAtoms(connectionAtomRuntime);

export function requestVoiceCaption(
  environmentId: EnvironmentId,
  input: TranscribeVoiceAttachmentInput,
  canSend: () => boolean = () => true,
) {
  attachmentEnvironment.requestVoiceCaption(
    appAtomRegistry,
    environmentId,
    input,
    () =>
      canSend() &&
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
        .voiceCaptions === true &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
  );
}

export function transcribeSentRecordings(
  environmentId: EnvironmentId,
  input: TranscribeVoiceAttachmentInput,
  attachments: ReadonlyArray<Parameters<typeof voiceMessageDuration>[0]>,
) {
  const voiceAttachments = attachments.filter((file) => voiceMessageDuration(file) !== null);
  if (voiceAttachments.length === 0 || !shouldTranscribeRecordings()) return;
  for (const file of voiceAttachments) {
    requestVoiceCaption(
      environmentId,
      {
        ...input,
        attachmentName: file.name,
        attachmentSizeBytes: file.sizeBytes,
      },
      shouldTranscribeRecordings,
    );
  }
}

import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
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
) {
  if (
    !appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .voiceCaptions ||
    !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
  )
    return;
  void runAtomCommand(
    appAtomRegistry,
    attachmentEnvironment.transcribeVoiceAttachment,
    { environmentId, input },
    { reportFailure: false, reportDefect: false },
  );
}

export function transcribeSentRecordings(
  environmentId: EnvironmentId,
  input: TranscribeVoiceAttachmentInput,
  attachments: ReadonlyArray<
    Parameters<typeof voiceMessageDuration>[0] & { readonly id?: string | undefined }
  >,
) {
  const voiceRecordings = attachments.filter((file) => voiceMessageDuration(file) !== null);
  if (voiceRecordings.length === 0 || !shouldTranscribeRecordings()) return;
  requestVoiceCaption(environmentId, input);
  if (
    !appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .voiceCaptions ||
    !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
  )
    return;
  for (const file of voiceRecordings) {
    if (file.id) {
      appAtomRegistry.get(
        attachmentEnvironment.voiceCaption({ environmentId, input: { attachmentId: file.id } }),
      );
    }
  }
}

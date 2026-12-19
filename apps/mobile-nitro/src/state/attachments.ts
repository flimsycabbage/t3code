import { createAttachmentEnvironmentAtoms } from "@t3tools/client-runtime/state/attachments";
import {
  AuthOrchestrationOperateScope,
  type MessageId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { readEnvironmentScope, serverEnvironment } from "./server.ts";

export const attachmentCommands = createAttachmentEnvironmentAtoms(connectionAtomRuntime);

export function voiceCaptionsEnabled() {
  const prefs = readPreferences();
  return prefs.dictationEnabled && prefs.rawAudioEnabled === true && prefs.voiceCaptionsEnabled;
}

export function transcribeSentRecordings(
  { environmentId, threadId }: ScopedThreadRef,
  messageId: MessageId,
  attachments: ReadonlyArray<Parameters<typeof voiceMessageDuration>[0]>,
) {
  const canSend = () =>
    voiceCaptionsEnabled() &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .voiceCaptions === true &&
    readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  for (const file of attachments) {
    if (voiceMessageDuration(file) === null) continue;
    attachmentCommands.requestVoiceCaption(
      appAtomRegistry,
      environmentId,
      {
        threadId,
        messageId,
        attachmentName: file.name,
        attachmentSizeBytes: file.sizeBytes,
      },
      canSend,
    );
  }
}

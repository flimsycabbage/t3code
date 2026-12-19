import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { Atom, AsyncResult } from "effect/reactivity";

import { awaitLocalVoiceCaption } from "../features/voice-input/localVoiceCaptions";
import { appAtomRegistry } from "./atom-registry";
import { attachmentEnvironment } from "./attachments";
import { mobilePreferencesAtom } from "./preferences";
import { readEnvironmentScope } from "./session";
import { environmentServerConfigsAtom } from "./server";

type SentAttachment = Parameters<typeof voiceMessageDuration>[0];

export const voiceCaptionsEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return (
    AsyncResult.isSuccess(preferences) &&
    preferences.value.dictationEnabled !== false &&
    preferences.value.rawAudioEnabled === true &&
    preferences.value.voiceCaptionsEnabled === true
  );
});

/** Saves the transcript streamed while recording, or asks the environment to transcribe the file. */
export function requestVoiceCaptionsForMessage(message: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<SentAttachment>;
}): void {
  const { environmentId, threadId, messageId, attachments } = message;
  const canSend = () =>
    appAtomRegistry.get(voiceCaptionsEnabledAtom) &&
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .voiceCaptions === true &&
    readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!canSend()) return;
  for (const attachment of attachments) {
    if (voiceMessageDuration(attachment) === null) continue;
    const request = {
      threadId,
      messageId,
      attachmentName: attachment.name,
      attachmentSizeBytes: attachment.sizeBytes,
    };
    void awaitLocalVoiceCaption(environmentId, attachment.name, attachment.sizeBytes).then(
      (outcome) => {
        if (outcome.kind === "silence") return;
        attachmentEnvironment.requestVoiceCaption(
          appAtomRegistry,
          environmentId,
          outcome.kind === "text" ? { ...request, text: outcome.text } : request,
          canSend,
        );
        if (outcome.kind !== "timeout") return;
        void outcome.pending.then((late) => {
          if (late.kind === "text") {
            attachmentEnvironment.requestVoiceCaption(
              appAtomRegistry,
              environmentId,
              { ...request, text: late.text },
              canSend,
            );
          }
        });
      },
    );
  }
}

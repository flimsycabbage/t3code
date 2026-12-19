import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { Atom, AsyncResult } from "effect/reactivity";

import { awaitLocalVoiceCaption } from "../features/voice-input/localVoiceCaptions";
import { appAtomRegistry } from "./atom-registry";
import { attachmentEnvironment } from "./attachments";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom } from "./server";

type SentAttachment = Parameters<typeof voiceMessageDuration>[0];

export const voiceCaptionsEnabledAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return (
    AsyncResult.isSuccess(preferences) &&
    preferences.value.rawAudioEnabled === true &&
    preferences.value.voiceCaptionsEnabled === true
  );
});

function requestVoiceCaption(
  environmentId: EnvironmentId,
  input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly attachmentName: string;
    readonly attachmentSizeBytes: number;
    readonly text?: string;
  },
  retry = true,
): void {
  void runAtomCommand(
    appAtomRegistry,
    attachmentEnvironment.transcribeVoiceAttachment,
    { environmentId, input },
    { reportFailure: false, reportDefect: false },
  ).then((result) => {
    if (result._tag === "Failure" && retry) {
      setTimeout(() => requestVoiceCaption(environmentId, input, false), 2_000);
    }
  });
}

/** Saves the transcript streamed while recording, or asks the environment to transcribe the file. */
export function requestVoiceCaptionsForMessage(message: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<SentAttachment>;
}): void {
  const { environmentId, threadId, messageId, attachments } = message;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (!config?.environment.capabilities.voiceCaptions) return;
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
        requestVoiceCaption(
          environmentId,
          outcome.kind === "text" ? { ...request, text: outcome.text } : request,
        );
        if (outcome.kind !== "timeout") return;
        void outcome.pending.then((late) => {
          if (late.kind === "text") {
            requestVoiceCaption(environmentId, { ...request, text: late.text });
          }
        });
      },
    );
  }
}

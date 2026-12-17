import { AudioModule } from "expo-audio";
import { createLiveVoiceRecorder } from "./voiceTranscription.android";

export function createVoiceRecorder(
  options: ConstructorParameters<typeof AudioModule.AudioRecorder>[0],
  mode: "local" | "raw-audio" = "local",
) {
  const live = createLiveVoiceRecorder();
  if (
    live &&
    (mode === "local" ||
      typeof live.prepareToStreamPcmAsync === "function" ||
      typeof live.prepareToRecordPcmAsync === "function")
  ) {
    return live;
  }
  live?.release();
  return new AudioModule.AudioRecorder(options);
}

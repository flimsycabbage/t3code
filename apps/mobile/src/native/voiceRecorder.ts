import { AudioModule } from "expo-audio";

export function createVoiceRecorder(
  options: ConstructorParameters<typeof AudioModule.AudioRecorder>[0],
  _mode: "local" | "raw-audio" = "local",
) {
  return new AudioModule.AudioRecorder(options);
}

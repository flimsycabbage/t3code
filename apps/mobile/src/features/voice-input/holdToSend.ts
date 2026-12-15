export const HOLD_TO_SEND_MIN_PRESS_MS = 300;
export const HOLD_TO_SEND_MIN_RECORDING_MS = 500;
export const HOLD_TO_SEND_CANCEL_ENTER_PX = 80;
export const HOLD_TO_SEND_CANCEL_EXIT_PX = 60;

export function computeSlideCancelDistance(
  startPageX: number,
  currentPageX: number,
  isRTL: boolean,
) {
  return (currentPageX - startPageX) * (isRTL ? 1 : -1);
}

export function nextSlideCancelArmed(currentlyArmed: boolean, distancePx: number) {
  return (
    distancePx >= (currentlyArmed ? HOLD_TO_SEND_CANCEL_EXIT_PX : HOLD_TO_SEND_CANCEL_ENTER_PX)
  );
}

export function resolveHoldToSendRelease(input: {
  readonly cancelArmed: boolean;
  readonly pressDurationMs: number;
  readonly recordingDurationMs: number | null;
  readonly rawAudioActive: boolean;
  readonly canSendAfterDictation: boolean;
}) {
  if (input.cancelArmed) return "cancel";
  if (
    input.pressDurationMs < HOLD_TO_SEND_MIN_PRESS_MS ||
    input.recordingDurationMs === null ||
    input.recordingDurationMs < HOLD_TO_SEND_MIN_RECORDING_MS
  ) {
    return "keep-recording";
  }
  return input.rawAudioActive && input.canSendAfterDictation ? "send" : "stop";
}

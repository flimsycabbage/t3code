import { describe, expect, it } from "vite-plus/test";

import {
  computeSlideCancelDistance,
  nextSlideCancelArmed,
  resolveHoldToSendRelease,
} from "./holdToSend";

describe("hold to send", () => {
  const hold = {
    pressDurationMs: 800,
    recordingDurationMs: 500,
    rawAudioActive: true,
    canSendAfterDictation: true,
    cancelArmed: false,
  };

  it("discards an armed hold even before the recorder is ready", () => {
    expect(resolveHoldToSendRelease({ ...hold, cancelArmed: true })).toBe("cancel");
    expect(
      resolveHoldToSendRelease({ ...hold, cancelArmed: true, recordingDurationMs: null }),
    ).toBe("cancel");
  });

  it("sends only eligible audio and otherwise finishes into the draft", () => {
    expect(resolveHoldToSendRelease(hold)).toBe("send");
    expect(resolveHoldToSendRelease({ ...hold, canSendAfterDictation: false })).toBe("stop");
    expect(resolveHoldToSendRelease({ ...hold, rawAudioActive: false })).toBe("stop");
  });

  it("keeps recording for a tap or when preparation consumed most of the hold", () => {
    expect(resolveHoldToSendRelease({ ...hold, pressDurationMs: 299 })).toBe("keep-recording");
    expect(resolveHoldToSendRelease({ ...hold, recordingDurationMs: null })).toBe("keep-recording");
    expect(resolveHoldToSendRelease({ ...hold, recordingDurationMs: 499 })).toBe("keep-recording");
  });

  it.each([false, true])("arms toward the leading edge with hysteresis (RTL %s)", (isRTL) => {
    const distance = (x: number) => computeSlideCancelDistance(120, x, isRTL);
    expect(nextSlideCancelArmed(false, distance(isRTL ? 40 : 200))).toBe(false);
    expect(nextSlideCancelArmed(false, distance(isRTL ? 199 : 41))).toBe(false);
    expect(nextSlideCancelArmed(false, distance(isRTL ? 200 : 40))).toBe(true);
    expect(nextSlideCancelArmed(true, distance(isRTL ? 180 : 60))).toBe(true);
    expect(nextSlideCancelArmed(true, distance(isRTL ? 179 : 61))).toBe(false);
  });
});

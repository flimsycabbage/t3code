import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import * as Haptics from "expo-haptics";
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { AppState, I18nManager, type GestureResponderEvent } from "react-native";

import {
  computeSlideCancelDistance,
  HOLD_TO_SEND_MIN_PRESS_MS,
  HOLD_TO_SEND_MIN_RECORDING_MS,
  nextSlideCancelArmed,
  resolveHoldToSendRelease,
} from "./holdToSend";

type Hold = {
  readonly ownerKey: string;
  readonly touchId: number;
  readonly startPageX: number;
  readonly pressStartedAt: number;
  readonly unsubscribe: () => void;
  recordingStartedAt: number | null;
  hintTimer: ReturnType<typeof setTimeout> | undefined;
  cancelArmed: boolean;
};

export type HoldToSendTouchHandlers = {
  readonly onTouchStart: (event: GestureResponderEvent) => boolean;
  readonly onTouchMove: (event: GestureResponderEvent) => void;
  readonly onTouchEnd: (event: GestureResponderEvent) => void;
  readonly onTouchCancel: (event: GestureResponderEvent) => void;
};

export function useHoldToSendGesture(input: {
  readonly enabled: boolean;
  readonly ownerKey: string;
  readonly state: VoiceInputState;
  readonly rawAudioActive: boolean;
  readonly canSendAfterDictation: boolean;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onSend: () => void;
  readonly onCancel: () => void;
}) {
  const hold = useRef<Hold | null>(null);
  const [hint, setHint] = useState<"slide" | "cancel" | null>(null);
  const { ownerKey, state } = input;
  const capturing = state.phase === "preparing" || state.phase === "recording";

  const clearHold = () => {
    const current = hold.current;
    if (!current) return;
    hold.current = null;
    clearTimeout(current.hintTimer);
    current.unsubscribe();
    setHint(null);
  };

  const resetGesture = useEffectEvent(clearHold);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- detach the native gesture when the draft changes or the composer unmounts
  useLayoutEffect(
    () => () => {
      if (hold.current?.ownerKey === ownerKey) resetGesture();
    },
    [ownerKey],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preparation and permission checks do not count as recorded audio
  useLayoutEffect(() => {
    if (!capturing) return resetGesture();
    const current = hold.current;
    if (state.phase !== "recording" || !current || current.recordingStartedAt !== null) return;
    const now = Date.now();
    current.recordingStartedAt = now;
    const hintDelayMs = Math.max(
      HOLD_TO_SEND_MIN_RECORDING_MS,
      HOLD_TO_SEND_MIN_PRESS_MS - (now - current.pressStartedAt),
    );
    clearTimeout(current.hintTimer);
    current.hintTimer = setTimeout(() => {
      if (hold.current !== current) return;
      current.hintTimer = undefined;
      setHint(current.cancelArmed ? "cancel" : "slide");
    }, hintDelayMs);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [capturing, state.phase]);

  const cancelHold = () => {
    if (hold.current?.ownerKey !== ownerKey) return;
    clearHold();
    input.onCancel();
  };

  const handlers: HoldToSendTouchHandlers = {
    onTouchStart: ({ nativeEvent }) => {
      if (
        !input.enabled ||
        hold.current ||
        nativeEvent.touches.length !== 1 ||
        (state.phase !== "idle" && (state.phase !== "error" || state.errorAction === "settings"))
      ) {
        return false;
      }
      const subscription = AppState.addEventListener("change", (status) => {
        if (status !== "active") cancelHold();
      });
      hold.current = {
        ownerKey,
        touchId: nativeEvent.identifier,
        startPageX: nativeEvent.pageX,
        pressStartedAt: Date.now(),
        recordingStartedAt: null,
        cancelArmed: false,
        unsubscribe: () => subscription.remove(),
        hintTimer: undefined,
      };
      input.onStart();
      return true;
    },
    onTouchMove: ({ nativeEvent }) => {
      const current = hold.current;
      if (!current) return;
      const point = nativeEvent.changedTouches.find((item) => item.identifier === current.touchId);
      if (!point) return;
      const distance = computeSlideCancelDistance(
        current.startPageX,
        point.pageX,
        I18nManager.isRTL,
      );
      const armed = nextSlideCancelArmed(current.cancelArmed, distance);
      if (armed === current.cancelArmed) return;
      current.cancelArmed = armed;
      if (armed) setHint("cancel");
      else
        setHint(
          current.recordingStartedAt !== null && current.hintTimer === undefined ? "slide" : null,
        );
      void Haptics.selectionAsync();
    },
    onTouchCancel: ({ nativeEvent }) => {
      const current = hold.current;
      if (
        current &&
        nativeEvent.changedTouches.some((item) => item.identifier === current.touchId)
      ) {
        cancelHold();
      }
    },
    onTouchEnd: ({ nativeEvent }) => {
      const current = hold.current;
      if (!current) return;
      const point = nativeEvent.changedTouches.find((item) => item.identifier === current.touchId);
      if (!point) return;
      const finalDistance = computeSlideCancelDistance(
        current.startPageX,
        point.pageX,
        I18nManager.isRTL,
      );
      const cancelArmed = nextSlideCancelArmed(current.cancelArmed, finalDistance);
      clearHold();
      if (current.ownerKey !== ownerKey || !capturing) return;
      const now = Date.now();
      const action = resolveHoldToSendRelease({
        cancelArmed,
        pressDurationMs: now - current.pressStartedAt,
        recordingDurationMs:
          current.recordingStartedAt === null ? null : now - current.recordingStartedAt,
        rawAudioActive: input.rawAudioActive,
        canSendAfterDictation: input.canSendAfterDictation,
      });
      if (action === "cancel") input.onCancel();
      if (action === "send") input.onSend();
      if (action === "stop") input.onStop();
    },
  };
  return { handlers, showHint: hint !== null && capturing, cancelArmed: hint === "cancel" };
}

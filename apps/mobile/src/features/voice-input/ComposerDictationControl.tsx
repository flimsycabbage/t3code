import type { VoiceInputErrorCode, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { memo, use, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  I18nManager,
  Linking,
  Platform,
  Pressable,
  View,
  type LayoutChangeEvent,
} from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { ComposerSurface } from "../../components/ComposerSurface";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import type { HoldToSendTouchHandlers } from "./useHoldToSendGesture";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { voiceInputAtom } from "./VoiceInputProvider";

const WAVEFORM_BAR_HEIGHT = 32;
const WAVEFORM_MIN_BAR_HEIGHT = 2;
const WAVEFORM_BAR_SPACING = 5;
const WAVEFORM_TIMING = {
  duration: 100,
  easing: Easing.out(Easing.quad),
  reduceMotion: ReduceMotion.System,
} as const;

const WaveformBar = memo(function WaveformBar(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly sampleIndex: number;
  readonly height?: number;
}) {
  const { audioLevels, sampleIndex } = props;
  const height = props.height ?? WAVEFORM_BAR_HEIGHT;
  const animatedStyle = useAnimatedStyle(() => {
    const level = audioLevels.value[sampleIndex] ?? 0;
    return {
      opacity: withTiming(0.22 + level * 0.78, WAVEFORM_TIMING),
      transform: [
        {
          scaleY: withTiming(
            (WAVEFORM_MIN_BAR_HEIGHT + level * (height - WAVEFORM_MIN_BAR_HEIGHT)) / height,
            WAVEFORM_TIMING,
          ),
        },
      ],
    };
  });

  return (
    <Animated.View
      className="w-0.5 rounded-full bg-foreground"
      style={[{ height }, animatedStyle]}
    />
  );
});

const COMPACT_WAVEFORM_BAR_COUNT = 8;
const COMPACT_WAVEFORM_BAR_HEIGHT = 14;

export const CompactVoiceWaveform = memo(function CompactVoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-center gap-0.5"
      style={{ height: COMPACT_WAVEFORM_BAR_HEIGHT }}
    >
      {Array.from({ length: COMPACT_WAVEFORM_BAR_COUNT }, (_, index) => (
        <WaveformBar
          key={index}
          audioLevels={props.audioLevels}
          height={COMPACT_WAVEFORM_BAR_HEIGHT}
          sampleIndex={VOICE_WAVEFORM_SAMPLE_COUNT - COMPACT_WAVEFORM_BAR_COUNT + index}
        />
      ))}
    </View>
  );
});

export const VoiceWaveform = memo(function VoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly height?: number;
}) {
  const height = Math.max(
    WAVEFORM_MIN_BAR_HEIGHT,
    Math.min(WAVEFORM_BAR_HEIGHT, props.height ?? WAVEFORM_BAR_HEIGHT),
  );
  const [barCount, setBarCount] = useState(0);
  const handleLayout = (event: LayoutChangeEvent) => {
    setBarCount(
      Math.max(
        1,
        Math.min(
          VOICE_WAVEFORM_SAMPLE_COUNT,
          Math.floor(event.nativeEvent.layout.width / WAVEFORM_BAR_SPACING),
        ),
      ),
    );
  };

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="min-w-0 flex-1 flex-row items-center justify-between overflow-hidden"
      style={{ height }}
      onLayout={handleLayout}
    >
      {Array.from({ length: barCount }, (_, index) => (
        <WaveformBar
          key={index}
          audioLevels={props.audioLevels}
          height={height}
          sampleIndex={VOICE_WAVEFORM_SAMPLE_COUNT - barCount + index}
        />
      ))}
    </View>
  );
});

const LEVEL_PILL_BAR_HEIGHT = 20;

export function ComposerDictationLevelPill(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>> | null;
  readonly showHint?: boolean;
  readonly cancelArmed?: boolean;
}) {
  const gt = useGT();
  const armed = props.cancelArmed === true;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className="self-center"
      style={{
        width: props.audioLevels ? "100%" : "auto",
        maxWidth: props.showHint ? 340 : 184,
      }}
    >
      <ComposerSurface
        animateLayout={false}
        style={{ borderRadius: 18, borderCurve: "circular", paddingHorizontal: 12 }}
      >
        <View className="min-h-9 flex-row items-center gap-2">
          {props.audioLevels ? (
            <View className="min-w-[36px] flex-1 flex-row">
              <VoiceWaveform audioLevels={props.audioLevels} height={LEVEL_PILL_BAR_HEIGHT} />
            </View>
          ) : null}
          {props.showHint ? (
            <View className="min-w-0 shrink flex-row items-center gap-1">
              <SymbolView
                name={armed ? "trash" : I18nManager.isRTL ? "chevron.right" : "chevron.left"}
                size={14}
                type="monochrome"
                tintColorClassName={armed ? "accent-danger-foreground" : "accent-icon-muted"}
              />
              <Text
                className={cn(
                  "shrink text-sm",
                  armed ? "text-danger-foreground" : "text-foreground-muted",
                )}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.8}
              >
                {armed ? gt`Release to cancel` : gt`Slide to cancel`}
              </Text>
            </View>
          ) : null}
        </View>
      </ComposerSurface>
    </View>
  );
}

function VoiceActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly icon: AppSymbolName;
  readonly loading?: boolean;
  readonly onPress: () => void;
  readonly onCancel?: (() => void) | undefined;
  readonly holdHandlers?: HoldToSendTouchHandlers | undefined;
}) {
  const { scale } = useAndroidControlSizing();
  const gt = useGT();
  const loading = props.loading === true;
  const touchIcon = useRef<AppSymbolName | null>(null);
  const startedHold = useRef(false);
  const activeTouchId = useRef<number | null>(null);
  const iconSize = Math.round((props.size === "large" ? 24 : 20) * scale);

  const releaseActiveTouch = (event: {
    readonly nativeEvent: {
      readonly identifier?: number;
      readonly changedTouches?: ReadonlyArray<{ readonly identifier: number }>;
    };
  }) => {
    const ownedTouchId = activeTouchId.current;
    if (ownedTouchId === null) return;
    const ended =
      event.nativeEvent.identifier === ownedTouchId ||
      event.nativeEvent.changedTouches?.some((item) => item.identifier === ownedTouchId) === true;
    if (ended) activeTouchId.current = null;
  };

  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ busy: props.loading, disabled: props.disabled && !loading }}
      className={cn(
        "size-[44px] shrink-0 items-center justify-center",
        !props.disabled && "active:opacity-70",
      )}
      accessibilityActions={
        props.onCancel ? [{ name: "cancel", label: gt`Cancel dictation` }] : undefined
      }
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "cancel") props.onCancel?.();
      }}
      onLongPress={
        props.onCancel
          ? () => {
              if (!startedHold.current) props.onCancel?.();
            }
          : undefined
      }
      disabled={props.disabled && !loading}
      onTouchStart={(event) => {
        if (activeTouchId.current !== null) return;
        const identifier = event.nativeEvent.identifier;
        activeTouchId.current = typeof identifier === "number" ? identifier : null;
        // Pressable can fire both callbacks after the mic has already changed to Stop.
        startedHold.current = props.holdHandlers?.onTouchStart(event) === true;
        touchIcon.current = props.disabled ? null : props.icon;
      }}
      onTouchMove={props.holdHandlers?.onTouchMove}
      onTouchEnd={(event) => {
        releaseActiveTouch(event);
        props.holdHandlers?.onTouchEnd(event);
      }}
      onTouchCancel={(event) => {
        releaseActiveTouch(event);
        props.holdHandlers?.onTouchCancel(event);
      }}
      onPress={(event) => {
        if (startedHold.current && "touches" in event.nativeEvent) return;
        // Keep the native button focused, but never let a cancelled Stop gesture start the mic.
        if (typeof event.nativeEvent.identifier === "number" && touchIcon.current !== props.icon)
          return;
        if (!props.disabled) props.onPress();
      }}
      style={{ opacity: props.disabled && !props.loading ? 0.4 : 1 }}
    >
      {/* Keep Pressable as the Fabric touch target when the icon swaps to the spinner during a hold. */}
      <View pointerEvents="none">
        {props.loading ? (
          <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
        ) : (
          <SymbolView
            name={props.icon}
            size={iconSize}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        )}
      </View>
    </Pressable>
  );
}

/**
 * What a failed dictation has to say. Silence is not a failure: it is a quiet note that clears
 * itself. `floating` gives the row its own surface for use above the composer, so it adds no height.
 */
export function ComposerDictationError(props: {
  readonly error: string | null;
  readonly code?: VoiceInputErrorCode | undefined;
  readonly floating?: boolean;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const heardNothing = props.error !== null && props.code === "no-speech";
  const { session } = useAtomValue(voiceInputAtom);
  const note = heardNothing ? props.error : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notify the session and VoiceOver when the note first becomes visible
  useEffect(() => {
    if (note === null || !session.showSilenceNote()) return;
    // Live regions reach TalkBack; VoiceOver needs an explicit announcement.
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(note);
  }, [note, session]);
  if (!props.error) return null;
  return (
    <View
      className={cn(
        "min-w-0 flex-row items-center gap-2 px-4 py-3",
        props.floating && "rounded-3xl border border-border bg-card",
      )}
    >
      <Text
        accessibilityLiveRegion="polite"
        accessibilityRole={heardNothing ? undefined : "alert"}
        className={cn(
          "min-w-0 flex-1 text-sm",
          heardNothing ? "text-foreground-muted" : "text-danger-foreground",
        )}
      >
        {props.error}
      </Text>
      {heardNothing ? null : (
        <Pressable
          accessibilityLabel={gt`Dismiss voice input error`}
          accessibilityRole="button"
          className="size-7 items-center justify-center active:opacity-70"
          hitSlop={8}
          onPress={props.onDismiss}
        >
          <SymbolView
            name="xmark"
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      )}
    </View>
  );
}

/**
 * Single-slot dictation button: mic when idle or errored, stop while recording,
 * and a non-tappable spinner while preparing or finishing.
 */
export function ComposerDictationButton(props: {
  readonly size?: "regular" | "large";
  readonly state: VoiceInputState;
  readonly statusLabel: string | null;
  readonly rawAudio?: boolean;
  readonly holdHandlers?: HoldToSendTouchHandlers | undefined;
  readonly isAvailable: boolean;
  readonly disabled?: boolean;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const phase = props.state.phase;
  if (!props.isAvailable) {
    if (phase !== "error" || props.state.errorCode === "no-speech") return null;
    const closeInspectorSheet = use(InspectorSheetContext);
    const openVoice = () => navigation.navigate("SettingsVoice");
    return (
      <VoiceActionButton
        size={props.size}
        accessibilityLabel={gt`Voice`}
        icon="gearshape"
        onPress={closeInspectorSheet ? () => closeInspectorSheet(openVoice) : openVoice}
      />
    );
  }

  const openSettings = phase === "error" && props.state.errorAction === "settings";
  const busy = phase === "preparing" || phase === "transcribing" || phase === "post-processing";
  const recording = phase === "recording";

  return (
    <VoiceActionButton
      size={props.size}
      accessibilityLabel={
        busy
          ? (props.statusLabel ?? gt`Preparing voice input`)
          : recording
            ? gt`Stop voice input`
            : openSettings
              ? gt`Open microphone settings`
              : props.rawAudio
                ? gt`Raw audio`
                : gt`Start dictation`
      }
      disabled={busy || (!recording && props.disabled)}
      icon={recording ? "stop.fill" : "mic"}
      loading={busy}
      holdHandlers={props.holdHandlers}
      onCancel={busy || recording ? props.onCancel : undefined}
      onPress={
        recording
          ? props.onStop
          : openSettings
            ? () => {
                props.onCancel();
                void Linking.openSettings();
              }
            : props.onStart
      }
    />
  );
}

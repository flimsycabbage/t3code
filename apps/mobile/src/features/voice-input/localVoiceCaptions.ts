import { truncateVoiceCaptionText, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";

const MAX_LOCAL_CAPTION_ENTRIES = 32;
const LOCAL_CAPTION_TTL_MS = 10 * 60_000;
const DEFAULT_CAPTION_AWAIT_MS = 1_500;

export type LiveVoiceCaptionOutcome =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "silence" }
  | { readonly kind: "failed" };

export type LocalVoiceCaptionState =
  | { readonly status: "running" }
  | { readonly status: "ready"; readonly text: string };

const RUNNING_CAPTION_STATE: LocalVoiceCaptionState = Object.freeze({ status: "running" });

type LocalVoiceCaptionEntry = (
  | { readonly status: "running"; readonly state: LocalVoiceCaptionState }
  | { readonly status: "ready"; readonly text: string; readonly state: LocalVoiceCaptionState }
  | { readonly status: "silence"; readonly state: null }
) & {
  readonly name: string;
  readonly sizeBytes: number;
  readonly promise: Promise<LiveVoiceCaptionOutcome>;
  readonly createdAt: number;
};

export function localVoiceCaptionKey(
  environmentId: EnvironmentId,
  name: string,
  sizeBytes: number,
): string {
  return JSON.stringify([environmentId, name, sizeBytes]);
}

const localVoiceCaptionsMapAtom = Atom.make<ReadonlyMap<string, LocalVoiceCaptionEntry>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:voice-input:local-captions"));

let expirationTimer: ReturnType<typeof setTimeout> | null = null;

function isExpired(entry: LocalVoiceCaptionEntry, now = Date.now()): boolean {
  return now - entry.createdAt > LOCAL_CAPTION_TTL_MS;
}

function scheduleExpiration(entries: ReadonlyMap<string, LocalVoiceCaptionEntry>): void {
  if (expirationTimer !== null) {
    clearTimeout(expirationTimer);
    expirationTimer = null;
  }
  if (entries.size === 0) return;
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of entries.values()) {
    if (entry.createdAt < earliest) earliest = entry.createdAt;
  }
  const delay = Math.max(0, earliest + LOCAL_CAPTION_TTL_MS - Date.now() + 50);
  expirationTimer = setTimeout(() => {
    expirationTimer = null;
    const now = Date.now();
    const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
    let changed = false;
    const next = new Map<string, LocalVoiceCaptionEntry>();
    for (const [key, entry] of current) {
      if (isExpired(entry, now)) {
        changed = true;
      } else {
        next.set(key, entry);
      }
    }
    if (changed) appAtomRegistry.set(localVoiceCaptionsMapAtom, next);
    scheduleExpiration(changed ? next : current);
  }, delay);
}

export const localVoiceCaptionAtom = Atom.family((key: string) =>
  Atom.map(localVoiceCaptionsMapAtom, (entries): LocalVoiceCaptionState | null => {
    const entry = entries.get(key);
    if (!entry || isExpired(entry)) return null;
    return entry.state;
  }).pipe(Atom.setIdleTTL(30_000), Atom.withLabel(`mobile:voice-input:local-caption:${key}`)),
);

export function normalizeLocalVoiceCaption(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = truncateVoiceCaptionText(raw);
  return text || null;
}

function pruneEntries(
  entries: ReadonlyMap<string, LocalVoiceCaptionEntry>,
  now: number,
): Map<string, LocalVoiceCaptionEntry> {
  const next = new Map<string, LocalVoiceCaptionEntry>();
  for (const [key, entry] of entries) {
    if (!isExpired(entry, now)) {
      next.set(key, entry);
    }
  }
  while (next.size >= MAX_LOCAL_CAPTION_ENTRIES) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

export function registerLiveVoiceCaption(
  environmentId: EnvironmentId,
  name: string,
  sizeBytes: number,
  promise: Promise<LiveVoiceCaptionOutcome>,
): void {
  const key = localVoiceCaptionKey(environmentId, name, sizeBytes);
  const createdAt = Date.now();
  const next = pruneEntries(appAtomRegistry.get(localVoiceCaptionsMapAtom), createdAt);
  next.set(key, {
    status: "running",
    state: RUNNING_CAPTION_STATE,
    name,
    sizeBytes,
    promise,
    createdAt,
  });
  appAtomRegistry.set(localVoiceCaptionsMapAtom, next);
  scheduleExpiration(next);
  void promise.then(
    (outcome) => {
      const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
      const existing = current.get(key);
      if (!existing || existing.promise !== promise) return;
      const updated = new Map(current);
      if (outcome.kind === "text") {
        const text = normalizeLocalVoiceCaption(outcome.text);
        if (text) {
          updated.set(key, {
            status: "ready",
            text,
            state: Object.freeze({ status: "ready", text }),
            name: existing.name,
            sizeBytes: existing.sizeBytes,
            promise,
            createdAt: existing.createdAt,
          });
        } else {
          updated.set(key, {
            status: "silence",
            state: null,
            name: existing.name,
            sizeBytes: existing.sizeBytes,
            promise,
            createdAt: existing.createdAt,
          });
        }
      } else if (outcome.kind === "silence") {
        updated.set(key, {
          status: "silence",
          state: null,
          name: existing.name,
          sizeBytes: existing.sizeBytes,
          promise,
          createdAt: existing.createdAt,
        });
      } else {
        updated.delete(key);
      }
      appAtomRegistry.set(localVoiceCaptionsMapAtom, updated);
      scheduleExpiration(updated);
    },
    () => {
      const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
      if (current.get(key)?.promise !== promise) return;
      const updated = new Map(current);
      updated.delete(key);
      appAtomRegistry.set(localVoiceCaptionsMapAtom, updated);
      scheduleExpiration(updated);
    },
  );
}

export function clearLocalVoiceCaption(
  environmentId: EnvironmentId,
  name: string,
  sizeBytes: number,
): void {
  const key = localVoiceCaptionKey(environmentId, name, sizeBytes);
  const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
  if (!current.has(key)) return;
  const updated = new Map(current);
  updated.delete(key);
  appAtomRegistry.set(localVoiceCaptionsMapAtom, updated);
  scheduleExpiration(updated);
}

export function clearLocalVoiceCaptionsForAttachment(name: string, sizeBytes: number): void {
  const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
  let changed = false;
  const updated = new Map<string, LocalVoiceCaptionEntry>();
  for (const [key, entry] of current) {
    if (entry.name === name && entry.sizeBytes === sizeBytes) {
      changed = true;
    } else {
      updated.set(key, entry);
    }
  }
  if (!changed) return;
  appAtomRegistry.set(localVoiceCaptionsMapAtom, updated);
  scheduleExpiration(updated);
}

export function readLocalVoiceCaptionOutcome(
  environmentId: EnvironmentId,
  name: string,
  sizeBytes: number,
): LiveVoiceCaptionOutcome | null {
  const key = localVoiceCaptionKey(environmentId, name, sizeBytes);
  const entry = appAtomRegistry.get(localVoiceCaptionsMapAtom).get(key);
  if (!entry || isExpired(entry) || entry.status === "running") return null;
  return entry.status === "ready" ? { kind: "text", text: entry.text } : { kind: "silence" };
}

export type LocalVoiceCaptionAwaitResult =
  | LiveVoiceCaptionOutcome
  | { readonly kind: "timeout"; readonly pending: Promise<LiveVoiceCaptionOutcome> };

export async function awaitLocalVoiceCaption(
  environmentId: EnvironmentId,
  name: string,
  sizeBytes: number,
  timeoutMs = DEFAULT_CAPTION_AWAIT_MS,
): Promise<LocalVoiceCaptionAwaitResult> {
  const key = localVoiceCaptionKey(environmentId, name, sizeBytes);
  const entry = appAtomRegistry.get(localVoiceCaptionsMapAtom).get(key);
  if (!entry || isExpired(entry)) return { kind: "failed" };
  if (entry.status === "ready") return { kind: "text", text: entry.text };
  if (entry.status === "silence") return { kind: "silence" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = entry.promise.catch((): LiveVoiceCaptionOutcome => ({ kind: "failed" }));
  try {
    return await Promise.race([
      pending,
      new Promise<LocalVoiceCaptionAwaitResult>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout", pending }), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

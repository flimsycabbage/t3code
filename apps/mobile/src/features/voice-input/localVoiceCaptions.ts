import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";

const MAX_LOCAL_CAPTION_ENTRIES = 32;
const LOCAL_CAPTION_TTL_MS = 10 * 60_000;
const DEFAULT_CAPTION_AWAIT_MS = 1_500;

export type LocalVoiceCaptionState =
  | { readonly status: "running" }
  | { readonly status: "ready"; readonly text: string };

type LocalVoiceCaptionEntry = (
  | { readonly status: "running" }
  | { readonly status: "ready"; readonly text: string }
) & {
  readonly promise: Promise<string | null>;
  readonly createdAt: number;
};

const localVoiceCaptionsMapAtom = Atom.make<ReadonlyMap<string, LocalVoiceCaptionEntry>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:voice-input:local-captions"));

export const localVoiceCaptionAtom = Atom.family((name: string) =>
  Atom.map(localVoiceCaptionsMapAtom, (entries): LocalVoiceCaptionState | null => {
    const entry = entries.get(name);
    if (!entry) return null;
    return entry.status === "ready" ? { status: "ready", text: entry.text } : { status: "running" };
  }),
);

export function normalizeLocalVoiceCaption(raw: string | null | undefined): string | null {
  const text = raw?.trim() ?? "";
  return text && text !== "no-speech" ? text : null;
}

function pruneEntries(
  entries: ReadonlyMap<string, LocalVoiceCaptionEntry>,
  now: number,
): Map<string, LocalVoiceCaptionEntry> {
  const next = new Map<string, LocalVoiceCaptionEntry>();
  for (const [key, entry] of entries) {
    if (now - entry.createdAt <= LOCAL_CAPTION_TTL_MS) {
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

export function registerLiveVoiceCaption(name: string, promise: Promise<string | null>): void {
  const createdAt = Date.now();
  const next = pruneEntries(appAtomRegistry.get(localVoiceCaptionsMapAtom), createdAt);
  next.set(name, { status: "running", promise, createdAt });
  appAtomRegistry.set(localVoiceCaptionsMapAtom, next);
  void promise.then(
    (raw) => {
      const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
      const existing = current.get(name);
      if (!existing || existing.promise !== promise) return;
      const text = normalizeLocalVoiceCaption(raw);
      const updated = new Map(current);
      if (text) {
        updated.set(name, { status: "ready", text, promise, createdAt: existing.createdAt });
      } else {
        updated.delete(name);
      }
      appAtomRegistry.set(localVoiceCaptionsMapAtom, updated);
    },
    () => {
      const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
      if (current.get(name)?.promise !== promise) return;
      const updated = new Map(current);
      updated.delete(name);
      appAtomRegistry.set(localVoiceCaptionsMapAtom, updated);
    },
  );
}

export function clearLocalVoiceCaption(name: string): void {
  const current = appAtomRegistry.get(localVoiceCaptionsMapAtom);
  if (!current.has(name)) return;
  const updated = new Map(current);
  updated.delete(name);
  appAtomRegistry.set(localVoiceCaptionsMapAtom, updated);
}

export function readLocalVoiceCaptionText(name: string): string | null {
  const entry = appAtomRegistry.get(localVoiceCaptionsMapAtom).get(name);
  return entry?.status === "ready" ? entry.text : null;
}

export async function awaitLocalVoiceCaption(
  name: string,
  timeoutMs = DEFAULT_CAPTION_AWAIT_MS,
): Promise<string | null> {
  const entry = appAtomRegistry.get(localVoiceCaptionsMapAtom).get(name);
  if (!entry) return null;
  if (entry.status === "ready") return entry.text;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      entry.promise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return normalizeLocalVoiceCaption(raw);
  } finally {
    clearTimeout(timer);
  }
}

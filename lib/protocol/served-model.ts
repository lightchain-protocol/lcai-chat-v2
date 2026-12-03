import { keccak256, stringToBytes } from "viem";

type MessageWithModelEvidence = {
  metadata?: {
    jobId?: number | null;
    groupId?: string | null;
    protocolMeta?: Record<string, unknown> | null;
  } | null;
  parts?: Array<{ type: string; data?: unknown }>;
};

/**
 * The id of the model that served a message. Live messages carry it on the
 * data-protocolMeta part emitted at first frame; reloaded ones also have it on
 * metadata.protocolMeta. Metadata wins when both exist — it is the record the
 * API stored.
 */
export function servedModelIdFromMessage(
  message: MessageWithModelEvidence
): string | undefined {
  const fromMeta = message.metadata?.protocolMeta?.model;
  if (typeof fromMeta === "string" && fromMeta.length > 0) {
    return fromMeta;
  }
  for (const part of message.parts ?? []) {
    if (part.type !== "data-protocolMeta" || !part.data) {
      continue;
    }
    const model = (part.data as { model?: unknown }).model;
    if (typeof model === "string" && model.length > 0) {
      return model;
    }
  }
  return;
}

/**
 * The per-turn group id of a multi-model sibling row, or undefined for an
 * ordinary single answer. Read from metadata.protocolMeta.groupId after a
 * reload, or the live data-protocolMeta part before the persist round trip —
 * the same dual-source rule as {@link servedModelIdFromMessage}. A top-level
 * metadata.groupId (set on live placeholder rows) is honored too.
 */
export function groupIdFromMessage(
  message: MessageWithModelEvidence
): string | undefined {
  const fromMeta = message.metadata?.protocolMeta?.groupId;
  if (typeof fromMeta === "string" && fromMeta.length > 0) {
    return fromMeta;
  }
  const topLevel = message.metadata?.groupId;
  if (typeof topLevel === "string" && topLevel.length > 0) {
    return topLevel;
  }
  for (const part of message.parts ?? []) {
    if (part.type !== "data-protocolMeta" || !part.data) {
      continue;
    }
    const groupId = (part.data as { groupId?: unknown }).groupId;
    if (typeof groupId === "string" && groupId.length > 0) {
      return groupId;
    }
  }
  return;
}

/**
 * The on-chain jobId a message is bound to, from metadata (reload) or the live
 * data-protocolMeta part (before persist). Feeds the per-column provenance chip.
 */
export function jobIdFromMessage(
  message: MessageWithModelEvidence
): number | undefined {
  const fromMeta = message.metadata?.jobId;
  if (typeof fromMeta === "number" && Number.isFinite(fromMeta)) {
    return fromMeta;
  }
  for (const part of message.parts ?? []) {
    if (part.type !== "data-protocolMeta" || !part.data) {
      continue;
    }
    const jobId = (part.data as { jobId?: unknown }).jobId;
    if (typeof jobId === "number" && Number.isFinite(jobId)) {
      return jobId;
    }
  }
  return;
}

export type ServedModelLabel = {
  /** What the proof panel shows on its "Model" row. */
  label: string;
  /**
   * Set when the model recorded at send time is not the model of the session
   * the job ran in. The panel says so instead of showing the recorded name.
   */
  picked?: string;
};

/**
 * Names the model that served a job for the proof panel. The session's model
 * id read from the chain wins over the name recorded at send time: the
 * recorded name is what the client meant to use, the session is what ran and
 * what the fee was charged for. An id that matches neither the catalogue nor
 * the hash of the recorded name is shown shortened, never as the recorded
 * name.
 */
export function servedModelLabel({
  sessionModelId,
  recordedName,
  models,
}: {
  sessionModelId?: string;
  recordedName?: string;
  models: ReadonlyArray<{ id: string; name: string }>;
}): ServedModelLabel | undefined {
  if (!sessionModelId) {
    return recordedName ? { label: recordedName } : undefined;
  }
  const wanted = sessionModelId.toLowerCase();
  // The live list only carries models that have a worker right now, so a
  // model can be missing from it; its on-chain id is the hash of its name.
  const name =
    models.find((model) => model.id.toLowerCase() === wanted)?.name ??
    (recordedName && keccak256(stringToBytes(recordedName)) === wanted
      ? recordedName
      : undefined);
  const label =
    name ?? `${sessionModelId.slice(0, 10)}…${sessionModelId.slice(-4)}`;
  if (recordedName && recordedName !== name) {
    return { label, picked: recordedName };
  }
  return { label };
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { WalletClient } from "viem";
import config, { isSortitionEnabled } from "@/config";
import { jobRegistryAbi } from "@/contracts/job-registry-abi";
import { workerRegistryAbi } from "@/contracts/worker-registry-abi";
import useWeb3Clients from "@/hooks/use-web3-clients";
import { $http } from "@/lib/http";
import { GatewayAuth } from "@/lib/protocol/gateway-auth";
import { GatewayClient } from "@/lib/protocol/gateway-client";
import { resolveModelSelection } from "@/lib/protocol/resolve-model";
import type {
  OnChainJob,
  SessionStatus,
  SubmitMode,
} from "@/lib/protocol/session";
import type { FailoverStatus, TrackedJob } from "@/lib/protocol/transport";
import { ProtocolTransport } from "@/lib/protocol/transport";
import { TransportHolder } from "@/lib/protocol/transport-holder";
import type { ProtocolLoadingStatus } from "@/lib/types";

/**
 * React hook that manages a LightChain protocol session.
 *
 * Lazily initializes on first use — session is created when getTransport()
 * is called (typically on first message send in chat.tsx).
 *
 * `modelId` is now always the real gateway hex model id, sourced directly
 * from the model picker (which reads live from /api/models via useModels()).
 * No more friendly-local-id fuzzy matching — resolveModelId() just confirms
 * the id is one of the currently-available models before using it, and
 * throws instead of silently falling back to models[0] if it isn't (a
 * silent fallback previously meant picking an unintended model with no
 * visible error).
 */
// biome-ignore lint/nursery/useMaxParams: positional args mirror the prior signature; an options object would churn every call site.
export function useProtocolSession(
  modelId: string,
  walletClient: WalletClient | undefined,
  address: string | undefined,
  chatId: string,
  /**
   * Submission mode for prompts. Re-evaluated on every send, so the chat can
   * flip from "wallet" to "delegated" the moment the user finishes setting up
   * a prepaid balance. Defaults to "wallet" (legacy per-prompt TX).
   */
  submitMode: SubmitMode = "wallet",
  /**
   * Device-local private memory prefix (lib/memory.ts), read once per send at
   * envelope assembly. A ref-backed getter keeps the lazily-created transport
   * in sync with later edits without recreating it.
   */
  getMemoryPrefix?: () => string
) {
  const [status, setStatus] = useState<SessionStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [failoverStatus, setFailoverStatus] = useState<FailoverStatus>("none");
  // Heartbeat-advertised capability set of the bound worker (web-search epic,
  // Story 16). Refreshed whenever the session status changes — the transport
  // only knows it after SessionManager.initialize() completes.
  const [workerCapabilities, setWorkerCapabilities] = useState<string[]>([]);
  const [progressStatus, setProgressStatus] =
    useState<ProtocolLoadingStatus>("idle");
  const [activeJobs, setActiveJobs] = useState<TrackedJob[]>([]);
  const [timedOutJob, setTimedOutJob] = useState<TrackedJob | null>(null);
  // The chat's one transport. Its builds are invalidated on every model, chat
  // or wallet change, so a build that was still resolving when the user
  // switched models can never be installed for the old model.
  const holderRef = useRef(new TransportHolder<ProtocolTransport>());
  const gatewayRef = useRef<GatewayClient | null>(null);
  const walletClientRef = useRef(walletClient);
  const addressRef = useRef(address);
  const submitModeRef = useRef<SubmitMode>(submitMode);
  const walletAddress = address ?? null;
  const lastWalletAddressRef = useRef<string | null>(walletAddress);
  // The selection as of the latest render. Transport builds read it from
  // here, not from a closure: @ai-sdk/react's useChat keeps the transport it
  // was first given for the life of the chat, so the send path calls this
  // hook's getTransport from the chat's FIRST render. A closure there would
  // build every later transport for the model selected at page load, and a
  // prompt sent to the newly picked model would open a session for the old
  // one. The model-switch effect below also uses it to tear down only when
  // the selection actually changes.
  const modelIdRef = useRef<string>(modelId);

  // Protocol always targets the first configured chain (lcaiDevnet),
  // regardless of which chain the wallet is connected to.
  const protocolChainId = config.chains[0].id;
  const { publicClient } = useWeb3Clients();

  useEffect(() => {
    walletClientRef.current = walletClient;
    addressRef.current = address;
  }, [address, walletClient]);

  useEffect(() => {
    submitModeRef.current = submitMode;
  }, [submitMode]);

  // Lazily create the gateway client — singleton per hook instance.
  // Auth piggybacks on the SIWE session token (lib/http.ts cache), so no
  // wallet signature is required to authenticate gateway calls.
  const getGateway = useCallback(() => {
    if (!gatewayRef.current) {
      gatewayRef.current = new GatewayClient(undefined, new GatewayAuth());
    }
    return gatewayRef.current;
  }, []);

  // Resolve the composer's selection to an on-chain model id.
  //
  // The selection is USUALLY a hex id from the picker, but not always: with no
  // `chat-model` cookie the page renders holding DEFAULT_CHAT_MODEL, which is
  // the legacy name, and chat.tsx only swaps it for the id once /api/models
  // resolves. The composer is live in that window, so a fast sender arrives
  // here with "llama3-8b" — which used to throw, blaming absent workers, while
  // the model had five. Names now resolve; only a genuinely unknown selection
  // throws, and it no longer claims to know anything about workers, because
  // /api/models is the registry and carries no liveness.
  const resolveModelId = useCallback(async (): Promise<string> => {
    const gateway = getGateway();
    const { models } = await gateway.getModels();

    if (models.length === 0) {
      throw new Error("No models available from gateway");
    }

    const selection = modelIdRef.current;
    const resolved = resolveModelSelection(selection, models);
    if (!resolved) {
      throw new Error(
        `Model ${selection} is not one this network serves — pick another from the model menu.`
      );
    }

    return resolved.id;
  }, [getGateway]);

  // Builds a transport for the current selection. Only the holder installs
  // it, and only if no model/chat/wallet change overtook the build.
  const createTransport = useCallback(async () => {
    const client = walletClientRef.current;
    if (!client?.account) {
      throw new Error(
        "Wallet not connected — cannot create protocol transport"
      );
    }

    const gateway = getGateway();
    const hexModelId = await resolveModelId();

    const jobRegistryAddress = config.jobRegistryAddress[protocolChainId];
    const aiConfigAddress = config.aiConfigAddress[protocolChainId];

    if (!jobRegistryAddress || jobRegistryAddress === "0x") {
      throw new Error(
        `JobRegistry address not configured for chain ${protocolChainId}`
      );
    }
    if (!aiConfigAddress || aiConfigAddress === "0x") {
      throw new Error(
        `AIConfig address not configured for chain ${protocolChainId}`
      );
    }

    const workerRegistryAddress = config.workerRegistryAddress[protocolChainId];
    if (!workerRegistryAddress || workerRegistryAddress === "0x") {
      throw new Error(
        `WorkerRegistry address not configured for chain ${protocolChainId}`
      );
    }

    const transport = new ProtocolTransport({
      gateway,
      modelId: hexModelId,
      sessionStorageKey: `lc-protocol-session:${chatId}`,
      walletClient: client,
      publicClient,
      jobRegistryAddress,
      aiConfigAddress,
      workerRegistryAddress,
      relayUrl: process.env.NEXT_PUBLIC_RELAY_URL || "ws://localhost:8888/ws",
      getSubmitMode: () => submitModeRef.current,
      getMemoryPrefix,
      registerProtocolSession: async ({
        chatId: targetChatId,
        sessionId,
        modelId: modelIdHex,
      }) => {
        const response = await $http.put(
          `/api/chat/${targetChatId}/protocol-session`,
          {
            sessionId,
            modelId: modelIdHex,
          }
        );
        if (!response.ok) {
          throw new Error(
            `Failed to register protocol session: ${response.status} ${response.statusText}`
          );
        }
      },
      persistence: {
        persistUserMessage: async ({
          chatId: messageChatId,
          message,
          selectedVisibilityType,
          systemPrompt,
          sessionId,
          jobId,
        }) => {
          const response = await $http.post(
            `/api/chat/${messageChatId}/messages`,
            {
              id: message.id,
              sessionId,
              role: "user",
              parts: message.parts ?? [],
              attachments: [],
              selectedVisibilityType,
              systemPrompt,
              completionState: "completed",
              relaySource: "protocol-user",
              ...(jobId != null ? { jobId } : {}),
              protocolMeta: { ...(jobId != null ? { jobId } : {}), sessionId },
            }
          );

          if (!response.ok) {
            throw new Error(
              `Failed to persist user message: ${response.status} ${response.statusText}`
            );
          }
        },
      },
    });
    transport.setOnSessionStatus((s) => {
      setStatus(s as SessionStatus);
      // Refresh capability snapshot — the transport only knows the bound
      // worker's capabilities after the session reaches "ready". Reading on
      // every status change keeps the chat input's Switch in sync.
      setWorkerCapabilities(transport.workerCapabilities);

      // A background pre-warm (first keystroke) opens the session before
      // anything is sent. Its statuses are not a turn: surfacing them made the
      // on-chain timeline appear, fully ticked, over an empty chat, and a warm
      // that failed would have shown a turn error for a message never sent.
      if (transport.isWarmingOnly) {
        return;
      }

      if (s === "preparing") {
        // In the sortition path the dispatcher blocks here for ~10-25 s while
        // a worker self-claims the slot — show "finding a worker" so the UI
        // doesn't look stuck. Legacy path shows the generic preparing label.
        setProgressStatus(
          isSortitionEnabled ? "finding_worker" : "preparing_chat"
        );
      } else if (s === "key_exchange") {
        setProgressStatus("preparing_chat");
      } else if (s === "creating") {
        setProgressStatus("writing_on_chain");
      } else if (s === "ready") {
        setProgressStatus("thinking");
      }

      if (s === "error") {
        setError("Session initialization failed");
        setProgressStatus("error");
      } else {
        setError(null);
      }
    });
    transport.setOnFailoverStatus(setFailoverStatus);
    transport.setOnProgressStatus(setProgressStatus);
    transport.setOnJobUpdate((job) => {
      setActiveJobs(transport.listJobs());
      // If the job was updated to completed, clear any pending timedOutJob for it
      if (
        job.status === "completed" ||
        job.status === "claimed" ||
        job.status === "disputed"
      ) {
        setTimedOutJob((prev) => (prev?.jobId === job.jobId ? null : prev));
      }
    });
    transport.setOnJobTimeout((job) => {
      setActiveJobs(transport.listJobs());
      setTimedOutJob(job);
    });
    return transport;
  }, [
    chatId,
    getGateway,
    resolveModelId,
    protocolChainId,
    publicClient,
    getMemoryPrefix,
  ]);

  // One transport per chat even when two callers race inside the async
  // model-resolution window (pre-warm on the first keystroke, send on Enter):
  // the holder shares the in-flight build.
  const getTransport = useCallback(
    () => holderRef.current.get(createTransport),
    [createTransport]
  );

  /** Drop relay + in-memory state; keep sessionStorage for this chat. */
  const releaseTransport = useCallback(() => {
    holderRef.current.take()?.release();
    gatewayRef.current = null;
    setStatus("idle");
    setError(null);
    setProgressStatus("idle");
    setActiveJobs([]);
    setTimedOutJob(null);
  }, []);

  /** Full teardown including persisted tab session (wallet change / disconnect). */
  const resetForWallet = useCallback(() => {
    holderRef.current.take()?.destroy();
    gatewayRef.current = null;
    setStatus("idle");
    setError(null);
    setFailoverStatus("none");
    setProgressStatus("idle");
    setActiveJobs([]);
    setTimedOutJob(null);
  }, []);

  // Cleanup on unmount — preserve per-chat sessionStorage so revisiting the chat restores the session
  useEffect(() => {
    return () => {
      holderRef.current.take()?.release();
    };
  }, []);

  const retryFailover = useCallback(async () => {
    await holderRef.current.installed?.retryFailover();
  }, []);

  const startNewSession = useCallback(() => {
    holderRef.current.installed?.startNewSession();
    resetForWallet();
  }, [resetForWallet]);

  useEffect(() => {
    if (
      lastWalletAddressRef.current &&
      walletAddress &&
      lastWalletAddressRef.current !== walletAddress
    ) {
      resetForWallet();
    }

    if (lastWalletAddressRef.current && !walletAddress) {
      resetForWallet();
    }

    lastWalletAddressRef.current = walletAddress;
  }, [resetForWallet, walletAddress]);

  useEffect(() => {
    if (!chatId) return;
    releaseTransport();
  }, [chatId, releaseTransport]);

  // NEW: tear down the transport when the user picks a different model
  // mid-chat. Without this, changing `modelId` was silently a no-op —
  // getTransport() would keep returning the already-built transport bound
  // to the old model, since only chatId changes triggered a release.
  // Skips the very first render (modelIdRef starts equal to modelId), so
  // this doesn't double-release alongside the chatId effect on mount.
  useEffect(() => {
    if (modelIdRef.current === modelId) return;
    modelIdRef.current = modelId;
    releaseTransport();
  }, [modelId, releaseTransport]);

  const claimJobTimeout = useCallback(async (jobId: number) => {
    const transport = holderRef.current.installed;
    if (!transport) throw new Error("No active transport");
    const result = await transport.claimJobTimeout(jobId);
    setActiveJobs(transport.listJobs());
    setTimedOutJob(null);
    return result;
  }, []);

  const disputeJob = useCallback(async (jobId: number) => {
    const transport = holderRef.current.installed;
    if (!transport) throw new Error("No active transport");
    const result = await transport.disputeJob(jobId);
    setActiveJobs(transport.listJobs());
    return result;
  }, []);

  const clearTimedOutJob = useCallback(() => {
    setTimedOutJob(null);
  }, []);

  // A session's model is fixed when it opens, so each one is read once.
  const sessionModelCacheRef = useRef(new Map<number, `0x${string}`>());

  /**
   * The model a session was opened for, read from the chain. This, not the
   * picker, is what served a job: the proof panel names the model from here.
   */
  const readSessionModelId = useCallback(
    async (sessionId: number): Promise<`0x${string}` | undefined> => {
      const cached = sessionModelCacheRef.current.get(sessionId);
      if (cached) return cached;
      const jobRegistryAddress = config.jobRegistryAddress[protocolChainId];
      if (!jobRegistryAddress || jobRegistryAddress === "0x") return;
      try {
        const session = await publicClient.readContract({
          address: jobRegistryAddress,
          abi: jobRegistryAbi,
          functionName: "getSession",
          args: [BigInt(sessionId)],
        });
        sessionModelCacheRef.current.set(sessionId, session.modelId);
        return session.modelId;
      } catch {
        // The panel falls back to the label recorded at send time.
        return;
      }
    },
    [protocolChainId, publicClient]
  );

  /** The bare Job struct; fetchOnChainJob adds the session's model. */
  const readOnChainJob = useCallback(
    async (jobId: number): Promise<OnChainJob | null> => {
      const transport = holderRef.current.installed;
      if (transport) {
        try {
          return await transport.getJob(jobId);
        } catch {
          return null;
        }
      }
      const jobRegistryAddress = config.jobRegistryAddress[protocolChainId];
      if (!jobRegistryAddress || jobRegistryAddress === "0x") {
        console.warn(
          "[fetchOnChainJob] no registry for chain",
          protocolChainId
        );
        return null;
      }
      try {
        const job = await publicClient.readContract({
          address: jobRegistryAddress,
          abi: jobRegistryAbi,
          functionName: "getJob",
          args: [BigInt(jobId)],
        });
        return {
          sessionId: Number(job.sessionId),
          worker: job.worker,
          state: job.state,
          escrowedFee: job.escrowedFee,
          submittedAt: Number(job.submittedAt),
          completedAt: Number(job.completedAt),
          deadline: Number(job.deadline),
          promptBlobHash: job.promptBlobHash,
          responseBlobHash: job.responseBlobHash,
          responseCiphertextHash: job.responseCiphertextHash,
          submitBlockNumber: Number(job.submitBlockNumber),
          completionBlockNumber: Number(job.completionBlockNumber),
        };
      } catch (err) {
        console.warn("[fetchOnChainJob] read failed", err);
        return null;
      }
    },
    [protocolChainId, publicClient]
  );

  /**
   * Reads a job straight from the chain, with the model of the session it ran
   * in. The proof panel needs this rather than the tracked-job cache (current
   * page load only) — a reloaded conversation still has to be verifiable, and
   * after a reload there is no transport until the next send, so fall back to
   * a plain publicClient read.
   */
  const fetchOnChainJob = useCallback(
    async (jobId: number): Promise<OnChainJob | null> => {
      const job = await readOnChainJob(jobId);
      if (!job) return null;
      const sessionModelId = await readSessionModelId(job.sessionId);
      return sessionModelId ? { ...job, sessionModelId } : job;
    },
    [readOnChainJob, readSessionModelId]
  );

  /** Stake bonded behind a worker, for the proof panel. Null on failure. */
  const fetchWorkerStake = useCallback(
    async (worker: string) => {
      const transport = holderRef.current.installed;
      if (transport) {
        try {
          return await transport.getWorkerStake(worker);
        } catch {
          return null;
        }
      }
      const workerRegistryAddress =
        config.workerRegistryAddress[protocolChainId];
      if (!workerRegistryAddress || workerRegistryAddress === "0x") return null;
      try {
        return await publicClient.readContract({
          address: workerRegistryAddress,
          abi: workerRegistryAbi,
          functionName: "getWorkerStake",
          args: [worker as `0x${string}`],
        });
      } catch {
        return null;
      }
    },
    [protocolChainId, publicClient]
  );

  /**
   * Cryptographic dispute with the evidence captured at receipt. Only filable
   * while the page session that received the answer is alive — the ciphertext
   * is never persisted, so post-reload this throws and the caller should
   * steer the user to the bond dispute.
   */
  const disputeResponseMismatch = useCallback(async (jobId: number) => {
    const transport = holderRef.current.installed;
    if (!transport) throw new Error("No active transport");
    const result = await transport.disputeResponseMismatch(jobId);
    setActiveJobs(transport.listJobs());
    return result;
  }, []);

  /** True while disputeResponseMismatch(jobId) can still be filed. */
  const hasMismatchEvidence = useCallback((jobId: number) => {
    return holderRef.current.installed?.hasMismatchEvidence(jobId) ?? false;
  }, []);

  /**
   * Live-session share evidence (ciphertext + signature) for one job, or null
   * once the window has passed. Backs the verifiable-transcript export.
   */
  const getShareEvidence = useCallback((jobId: number) => {
    return holderRef.current.installed?.getShareEvidence(jobId) ?? null;
  }, []);

  return {
    status,
    error,
    failoverStatus,
    workerCapabilities,
    progressStatus,
    activeJobs,
    timedOutJob,
    getTransport,
    reset: resetForWallet,
    retryFailover,
    startNewSession,
    claimJobTimeout,
    disputeJob,
    clearTimedOutJob,
    fetchOnChainJob,
    fetchWorkerStake,
    getShareEvidence,
    disputeResponseMismatch,
    hasMismatchEvidence,
  };
}

import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Runtime, RenewResult, Message, PollResult } from "./runtime.js";
import { RuntimeError } from "./runtime.js";
import type { CheckpointBinding, CheckpointStoreHandle } from "./checkpoint.js";
import { sameCheckpointBinding } from "./checkpoint.js";

export function computeRenewalThreshold(pollIntervalMs: number): number {
  return Math.max(pollIntervalMs * 3, 120_000);
}

export function isTerminalRenewError(err: unknown): boolean {
  if (err instanceof RuntimeError) {
    return ["session-expired", "agent-not-in-session", "authentication", "server-binding-mismatch", "verification-mode-mismatch", "capacity"].includes(err.code);
  }
  return false;
}

const MAX_SKIP_CYCLES = 6;

/**
 * Bounded checkpoint (re)loads per delivery operation. The awaited load is a
 * race window in which a same-session join can rewrite the active CLI
 * identity; the post-load revalidation reloads a changed binding's own key.
 * A binding that keeps changing under the load backs off and retries on a
 * later cycle — a safe retry, never a permanent block.
 */
const MAX_CHECKPOINT_LOAD_ATTEMPTS = 3;

export interface SessionTracker {
  /** Committed delivery checkpoint cursor — advanced only after admission (or deliberate filtering). */
  cursor: string | undefined;
  consecutiveErrors: number;
  lastPollAt: string | null;
  state: SessionPollState;
  skipUntilCycle: number;
  expiresAt: Date | null;
  ttl: number | null;
  /** Binding resolved at checkpoint-load time; used for every save of this tracker. */
  binding: CheckpointBinding | null;
  /** Whether the checkpoint load has been attempted for this tracker. */
  checkpointLoaded: boolean;
  /** Fail-closed diagnostic when the consumer is blocked by an invalid/absent-capability checkpoint. */
  blockedReason: string | null;
  /** Fetched batch held in memory through delivery errors (or while paused); retried without re-fetch. */
  heldBatch: { messages: Message[]; nextCursor: string; binding: CheckpointBinding } | null;
  /** Admitted-but-uncommitted state held in memory while the checkpoint save is retried (enqueue is never repeated). The wake intent is stored independent of per-operation counts and retained across every failed save. */
  pendingSave: { cursor: string; binding: CheckpointBinding; wake: { deliveryKey: string } | undefined } | null;
}

/** Outcome of attemptRenewal: indicates what happened and what the caller should do next. */
export interface RenewalOutcome {
  renewed: boolean;
  attempted: boolean;
  backoffReset: boolean;
  sentinelSet: boolean;
  lastError?: unknown;
}

/**
 * Attempts to renew a session with retry logic. Mutates tracker on success (expiresAt, ttl, backoff reset)
 * or on null+failure (writes sentinel). Returns outcome flags so caller knows if a warning should be emitted.
 */
export async function attemptRenewal(
  runtime: Runtime,
  sessionId: string,
  tracker: SessionTracker,
  now: number,
  pollIntervalMs: number
): Promise<RenewalOutcome> {
  const threshold = computeRenewalThreshold(pollIntervalMs);
  const needsRenewal = tracker.expiresAt === null || now + threshold >= tracker.expiresAt.getTime();

  if (!needsRenewal) {
    return { renewed: false, attempted: false, backoffReset: false, sentinelSet: false };
  }

  let renewSuccess = false;
  let renewResult: RenewResult | undefined;
  let lastError: unknown | undefined;

  try {
    renewResult = await runtime.renew(sessionId);
    renewSuccess = true;
  } catch (firstErr: unknown) {
    lastError = firstErr;
    if (!isTerminalRenewError(firstErr)) {
      await new Promise(r => setTimeout(r, 300));
      try {
        renewResult = await runtime.renew(sessionId);
        renewSuccess = true;
        lastError = undefined;
      } catch (retryErr: unknown) {
        lastError = retryErr;
      }
    }
  }

  const wasBackoff = tracker.state === "backoff";

  if (renewSuccess && renewResult) {
    tracker.expiresAt = new Date(renewResult.expiresAt);
    tracker.ttl = renewResult.ttl;
    if (wasBackoff) {
      tracker.consecutiveErrors = 0;
      tracker.skipUntilCycle = 0;
      tracker.state = "polling";
    }
    return {
      renewed: true,
      attempted: true,
      backoffReset: wasBackoff,
      sentinelSet: false,
    };
  }

  const sentinelSet = tracker.expiresAt === null;
  if (sentinelSet) {
    tracker.expiresAt = new Date(now + pollIntervalMs * 4);
  }
  return {
    renewed: false,
    attempted: true,
    backoffReset: false,
    sentinelSet,
    lastError,
  };
}

function buildHealthFilePath(agentName?: string): string {
  const suffix = agentName ? `-${agentName.replace(/[^a-zA-Z0-9_-]/g, "_")}` : "";
  return resolve(tmpdir(), `nexus-messaging-health${suffix}.json`);
}

function persistHealth(healthFile: string, health: ServiceHealth): void {
  try {
    writeFileSync(healthFile, JSON.stringify(health), "utf-8");
  } catch {
    // best-effort — /tmp should always be writable
  }
}

export function readPersistedHealth(agentName?: string): ServiceHealth | null {
  try {
    const healthFile = buildHealthFilePath(agentName);
    if (!existsSync(healthFile)) return null;
    const raw = readFileSync(healthFile, "utf-8");
    return JSON.parse(raw) as ServiceHealth;
  } catch {
    return null;
  }
}

export type ServiceLoopState =
  | "idle"
  | "starting"
  | "running"
  | "stopping"
  | "stopped";

export type SessionPollState =
  | "joining"
  | "polling"
  | "backoff"
  | "blocked"
  | "stopped";

export interface SessionHealth {
  state: SessionPollState;
  lastPollAt: string | null;
  cursor: string | undefined;
  consecutiveErrors: number;
  blockedReason?: string | null;
}

export interface ServiceHealth {
  state: ServiceLoopState;
  sessions: Record<string, SessionHealth>;
}

/**
 * Explicit, verifiable result of the delivery funnel (per Nexus session):
 * admission means exactly `enqueueSystemEvent === true` (or a batch the
 * self/system filter deliberately emptied). `admitted !== true` is a delivery
 * error — the batch is held, not dropped.
 */
export interface DeliveryFunnelOutcome {
  /** Messages left by the self/system filter for delivery. */
  deliverable: number;
  /** Messages admitted by `enqueueSystemEvent` returning exactly `true`. */
  enqueued: number;
  /** Affirmative delivery admission — exactly true admits and commit progress. */
  admitted: boolean;
  /** Resolved delivery session key; used for the post-commit (best-effort) wake. */
  deliveryKey?: string;
  /** Diagnostic for a delivery failure (admitted false). */
  error?: string;
}

/** Result of one serialized per-consumer delivery operation. */
export interface SessionDeliveryResult {
  sessionId: string;
  /** Messages fetched from the server in THIS operation (held/save retries count 0 — no new fetch). */
  fetched: number;
  /** Messages admitted by enqueue in THIS operation (save-only retries count 0 — no new admission). */
  enqueued: number;
  /** Whether the delivery checkpoint was committed (or save-retry settled) in this operation. */
  committed: boolean;
  /** Whether a fetched batch was held in memory (delivery error / save retry pending). */
  held: boolean;
  /** Whether the consumer is blocked (fail-closed checkpoint validation). */
  blocked: boolean;
  /** Whether the operation was skipped (no tracker, paused, stopped, or no work). */
  skipped: boolean;
  /** Whether this operation issued a fresh server poll. */
  polled: boolean;
  error?: string;
}

export interface ServiceLoopConfig {
  runtime: Runtime;
  sessions: string[];
  pollIntervalMs: number;
  autoRejoin: boolean;
  agentName?: string;
  /** Retained delivery checkpoint store (fail-closed; a missing capability blocks delivery). */
  checkpoint: CheckpointStoreHandle;
  /**
   * Resolves the checkpoint binding for a session (effective server incl. path,
   * effective identity, session id, resolved OpenClaw consumer). May throw
   * (e.g. strict server-binding mismatch) — the consumer is then blocked.
   */
  resolveBinding: (sessionId: string) => CheckpointBinding;
  /**
   * The per-session delivery funnel: self/system filtering plus one enqueue per
   * session/batch. Returns an explicit affirmative result; errors are carried
   * in the outcome instead of being swallowed.
   */
  onMessage: (sessionId: string, messages: Message[], binding: CheckpointBinding) => Promise<DeliveryFunnelOutcome>;
  /** Best-effort wake requested only after a checkpoint commit that admitted messages. */
  onWake?: (deliveryKey: string) => void;
}

export interface ForcePollResult {
  polled: string[];
  /** Fetched messages (unchanged meaning — fetched, not processed). */
  messagesReceived: number;
  /** Messages admitted by enqueue across the forced poll. */
  messagesEnqueued: number;
  /** Session ids whose delivery checkpoint was committed by this forced poll. */
  committed: string[];
  /** Per-session admission/commit state and failures, surfaced distinctly. */
  results: SessionDeliveryResult[];
}

export interface ServiceLoop {
  start(): void;
  stop(): Promise<void>;
  getHealth(): ServiceHealth;
  addSession(sessionId: string): void;
  removeSession(sessionId: string): void;
  pauseSession(sessionId: string): Promise<() => Promise<void>>;
  forcePoll(sessionId?: string): Promise<ForcePollResult>;
}

function newTracker(): SessionTracker {
  return {
    cursor: undefined,
    consecutiveErrors: 0,
    lastPollAt: null,
    state: "joining",
    skipUntilCycle: 0,
    expiresAt: null,
    ttl: null,
    binding: null,
    checkpointLoaded: false,
    blockedReason: null,
    heldBatch: null,
    pendingSave: null,
  };
}

export function createServiceLoop(config: ServiceLoopConfig): ServiceLoop {
  const healthFile = buildHealthFilePath(config.agentName);
  let loopState: ServiceLoopState = "idle";
  const trackers = new Map<string, SessionTracker>();
  const paused = new Map<string, number>();
  const inFlight = new Map<string, Set<Promise<unknown>>>();
  const sessionChains = new Map<string, Promise<unknown>>();
  let loopTimerId: ReturnType<typeof setInterval> | null = null;
  let currentCycle: number = 0;
  // Start/stop generation: a stop during an interrupted start invalidates the
  // stale start continuation so a half-started loop never begins committing.
  let lifecycleGeneration = 0;

  async function track<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve().then(operation);
    const work = inFlight.get(sessionId) ?? new Set<Promise<unknown>>();
    work.add(pending); inFlight.set(sessionId, work);
    try { return await pending; }
    finally { work.delete(pending); if (!work.size) inFlight.delete(sessionId); }
  }

  /**
   * Serialized per-consumer delivery operation: every poll/delivery/commit for
   * one session runs through this queue, so the periodic tick, `forcePoll`, and
   * pause-release delivery never interleave polls or produce out-of-order
   * commits for the same consumer. Queued work registers in `inFlight` so
   * pause/stop drains cover it; each operation re-checks its preconditions when
   * it starts, so queued-but-not-started work becomes a no-op after stop/pause.
   */
  function serializeSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const tail = sessionChains.get(sessionId) ?? Promise.resolve();
    const run = tail.then(() => operation(), () => operation());
    const work = inFlight.get(sessionId) ?? new Set<Promise<unknown>>();
    work.add(run); inFlight.set(sessionId, work);
    const settle = () => { work.delete(run); if (!work.size) inFlight.delete(sessionId); };
    run.then(settle, settle);
    sessionChains.set(sessionId, run.then(() => undefined, () => undefined));
    return run;
  }

  function setBackoff(tracker: SessionTracker): void {
    // A tracker already settled as stopped by a drain never re-enters backoff.
    if (tracker.state === "stopped") return;
    const skipCycles = Math.min(Math.pow(2, tracker.consecutiveErrors), MAX_SKIP_CYCLES);
    tracker.skipUntilCycle = currentCycle + Math.max(skipCycles, 1);
    tracker.state = "backoff";
  }

  // Narrowing-defeating predicates: an awaited call (checkpoint load, poll,
  // join) can change the tracker/loop state while the current operation is
  // suspended, so these must be re-read rather than narrowed inline.
  function trackerStopped(tracker: SessionTracker): boolean {
    return tracker.state === "stopped";
  }
  function loopSettling(): boolean {
    return loopState === "stopping" || loopState === "stopped";
  }

function skippedResult(sessionId: string, extra: Partial<SessionDeliveryResult> = {}): SessionDeliveryResult {
  return { sessionId, fetched: 0, enqueued: 0, committed: false, held: false, blocked: false, skipped: true, polled: false, ...extra };
}

  function blockTracker(sessionId: string, tracker: SessionTracker, reason: string): SessionDeliveryResult {
    // A load returning blocked while its operation settles during a stop
    // records the diagnostic but never overwrites the stopped state.
    if (tracker.state !== "stopped") tracker.state = "blocked";
    tracker.blockedReason = reason;
    console.error(`[nexus-messaging] Session ${sessionId} automatic delivery blocked: ${reason}`);
    return { sessionId, fetched: 0, enqueued: 0, committed: false, held: false, blocked: true, skipped: false, polled: false, error: reason };
  }

  /** Persists the committed cursor after admission; handles save-failure hold and the post-commit wake. */
  async function commitCheckpoint(
    sessionId: string,
    tracker: SessionTracker,
    binding: CheckpointBinding,
    nextCursor: string,
    fetched: number,
    enqueued: number,
    wake: { deliveryKey: string } | undefined,
    polled: boolean,
  ): Promise<SessionDeliveryResult> {
    if (tracker.heldBatch) tracker.heldBatch = null;
    try {
      if (nextCursor !== tracker.cursor) {
        await config.checkpoint.save(binding, nextCursor);
      }
    } catch (err: unknown) {
      // Admitted-but-uncommitted: hold the state in memory, block the next
      // fetch, and retry the SAVE only — the enqueue is never repeated. The
      // wake intent is retained through every failed save retry.
      tracker.pendingSave = { cursor: nextCursor, binding, wake };
      tracker.consecutiveErrors++;
      setBackoff(tracker);
      console.error(`[nexus-messaging] Checkpoint save failed for session ${sessionId}: ${err instanceof Error ? err.message : String(err)} (admission held; retrying the save only, no re-enqueue)`);
      return { sessionId, fetched, enqueued, committed: false, held: true, blocked: false, skipped: false, polled, error: `checkpoint save failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    tracker.cursor = nextCursor;
    tracker.consecutiveErrors = 0;
    if (tracker.state !== "stopped") tracker.state = "polling";
    if (fetched > 0 || enqueued > 0) {
      console.log(`[nexus-messaging] Session ${sessionId} delivery: fetched=${fetched} enqueued=${enqueued} committed cursor=${nextCursor}; processing unknown`);
    }
    if (wake !== undefined) {
      // Wake requested only after commit, best-effort, exactly once per
      // admission (a save-retry commit wakes even though it enqueues nothing).
      try {
        config.onWake?.(wake.deliveryKey);
      } catch (err: unknown) {
        console.warn(`[nexus-messaging] Post-commit wake request failed (best-effort, admission unaffected):`, err);
      }
    }
    return { sessionId, fetched, enqueued, committed: true, held: false, blocked: false, skipped: false, polled };
  }

  /**
   * Delivery admission + checkpoint save + wake for one fetched (or held)
   * batch. The batch stays bound to its original binding tuple through
   * settling: the enqueue destination and the checkpoint save both use that
   * tuple, never a re-resolved one. `fetchedCount` counts only messages newly
   * fetched in the CURRENT operation (held retries report 0).
   */
  async function attemptDelivery(
    sessionId: string,
    tracker: SessionTracker,
    binding: CheckpointBinding,
    messages: Message[],
    nextCursor: string,
    fetchedCount: number,
    polled: boolean,
  ): Promise<SessionDeliveryResult> {

    // An empty batch commits directly (no enqueue, no funnel call, no wake):
    // no messages were fetched, so there is nothing to admit or filter.
    if (messages.length === 0) {
      return commitCheckpoint(sessionId, tracker, binding, nextCursor, 0, 0, undefined, polled);
    }

    let outcome: DeliveryFunnelOutcome;
    try {
      outcome = await config.onMessage(sessionId, messages, binding);
    } catch (err: unknown) {
      outcome = {
        admitted: false,
        deliverable: messages.length,
        enqueued: 0,
        error: `delivery funnel threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (outcome.admitted !== true) {
      // Delivery error: hold the fetched batch in memory, no commit, no
      // progress; the session enters error handling with the diagnostic.
      holdBatch(tracker, binding, messages, nextCursor);
      tracker.consecutiveErrors++;
      setBackoff(tracker);
      console.error(`[nexus-messaging] Delivery error for session ${sessionId}: ${outcome.error ?? "enqueue did not admit the batch"} (batch held, no commit)`);
      return { sessionId, fetched: fetchedCount, enqueued: 0, committed: false, held: true, blocked: false, skipped: false, polled, error: outcome.error };
    }

    // Admitted (or deliberately filtered to empty). Commit the checkpoint.
    return commitCheckpoint(
      sessionId,
      tracker,
      binding,
      nextCursor,
      fetchedCount,
      outcome.enqueued,
      outcome.deliveryKey !== undefined ? { deliveryKey: outcome.deliveryKey } : undefined,
      polled,
    );
  }

  function holdBatch(tracker: SessionTracker, binding: CheckpointBinding, messages: Message[], nextCursor: string): void {
    const held = tracker.heldBatch;
    if (held) {
      const seen = new Set(held.messages.map((m) => m.id));
      for (const message of messages) {
        if (!seen.has(message.id)) held.messages.push(message);
      }
      held.nextCursor = nextCursor;
    } else {
      tracker.heldBatch = { messages: [...messages], nextCursor, binding };
    }
  }

  /**
   * Delivers a held buffer (messages fetched while the session was paused, or
   * held through a delivery error) through the serialized admission path.
   * Used by pause-release: the release returns a Promise<void> that callers
   * await; no synchronous delivery guarantee is made or implied. A release
   * after stop (or into a removed/replaced tracker) enqueues and commits
   * nothing — the held buffer belongs to the stopped lifecycle.
   */
  function deliverHeldBuffer(sessionId: string, tracker: SessionTracker): Promise<SessionDeliveryResult> {
    return serializeSession(sessionId, async () => {
      const held = tracker.heldBatch;
      if (
        !held
        || trackers.get(sessionId) !== tracker
        || tracker.state === "stopped"
        || loopState === "stopping"
        || loopState === "stopped"
        || paused.has(sessionId)
      ) {
        return skippedResult(sessionId);
      }
      return attemptDelivery(sessionId, tracker, held.binding, held.messages, held.nextCursor, 0, false);
    });
  }

  /**
   * The serialized per-consumer delivery operation: binding resolution and
   * checkpoint load (before the session's first poll, and re-validated before
   * every fresh poll), save-only retry, held-batch retry, poll, admission,
   * commit, wake — in that order. Never throws; failures are carried in the
   * result and handled through the session's error handling.
   */
  async function runDeliveryOperation(sessionId: string): Promise<SessionDeliveryResult> {
    const tracker = trackers.get(sessionId);
    if (!tracker) {
      return skippedResult(sessionId);
    }
    if (paused.has(sessionId) || tracker.state === "stopped") {
      return skippedResult(sessionId);
    }
    if (loopState === "stopping" || loopState === "stopped") {
      return skippedResult(sessionId);
    }
    if (tracker.state === "blocked") {
      return { sessionId, fetched: 0, enqueued: 0, committed: false, held: false, blocked: true, skipped: false, polled: false, error: tracker.blockedReason ?? "checkpoint blocked" };
    }

    // Save-only retry: an admitted-but-uncommitted batch retries the save; the
    // next fetch stays blocked and the enqueue is never repeated. The pending
    // state keeps its original binding tuple and wake intent through settling.
    if (tracker.pendingSave) {
      const pending = tracker.pendingSave;
      tracker.pendingSave = null;
      const result = await commitCheckpoint(sessionId, tracker, pending.binding, pending.cursor, 0, 0, pending.wake, false);
      if (result.committed) {
        console.log(`[nexus-messaging] Session ${sessionId} checkpoint committed after save retry (cursor ${pending.cursor}); enqueue was not repeated`);
      }
      return result;
    }

    // Held batch: retry delivery of the fetched batch without re-fetching.
    // The batch stays bound to its original tuple through settling.
    if (tracker.heldBatch) {
      return attemptDelivery(sessionId, tracker, tracker.heldBatch.binding, tracker.heldBatch.messages, tracker.heldBatch.nextCursor, 0, false);
    }

    // Resolve the effective binding before every fresh poll. A changed
    // server/identity/consumer must never poll the new source with the old
    // cursor: the new binding key is loaded instead (a valid record supplies
    // its own cursor; a genuinely absent record bootstraps from undefined; an
    // invalid record blocks — never bootstrapped).
    let binding: CheckpointBinding;
    try {
      binding = config.resolveBinding(sessionId);
    } catch (err: unknown) {
      return blockTracker(sessionId, tracker, `effective binding could not be resolved: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!tracker.checkpointLoaded || !tracker.binding || !sameCheckpointBinding(tracker.binding, binding)) {
      // The awaited load is a race window: a same-session join (nexus_join,
      // auto-rejoin, an external CLI join) can rewrite the active CLI
      // identity or the strict routing state while the load is in flight.
      // The loaded tuple is therefore revalidated before anything polls — a
      // changed tuple reloads its own key instead of polling (and
      // committing) the loaded cursor under a different identity/server, and
      // an invalid record of the stale tuple only blocks while that tuple is
      // still the effective binding.
      // checkpointLoaded stays false through the load, the revalidation, and
      // any reload of a changed binding: it is marked true only once the
      // binding is confirmed stable and the valid-or-absent outcome has been
      // applied to tracker.cursor, so a transient failure or churn always
      // forces the record to be loaded again — never a poll of an undefined
      // or stale cursor.
      tracker.checkpointLoaded = false;
      for (let loadAttempt = 0; ; loadAttempt++) {
        if (loadAttempt >= MAX_CHECKPOINT_LOAD_ATTEMPTS) {
          const reason = `effective binding for session ${sessionId} kept changing while the checkpoint was loaded; retrying on a later cycle`;
          tracker.consecutiveErrors++;
          setBackoff(tracker);
          console.error(`[nexus-messaging] Session ${sessionId} ${reason}`);
          return { sessionId, fetched: 0, enqueued: 0, committed: false, held: false, blocked: false, skipped: false, polled: false, error: reason };
        }
        if (tracker.binding && !sameCheckpointBinding(tracker.binding, binding)) {
          console.warn(
            `[nexus-messaging] Session ${sessionId} effective binding changed (${tracker.binding.server}/${tracker.binding.agentId}/consumer ${tracker.binding.consumerKey} -> ${binding.server}/${binding.agentId}/consumer ${binding.consumerKey}); the prior cursor is not reused`
          );
          tracker.cursor = undefined;
        }
        tracker.binding = binding;
        let loaded;
        try {
          loaded = await config.checkpoint.load(binding);
        } catch (err: unknown) {
          return blockTracker(sessionId, tracker, `checkpoint load failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        // A stop, pause, replacement, or settling that landed while this load
        // awaited is guarded immediately — before revalidation and before any
        // reload: a stopped or replaced tracker never starts another load.
        // The original stop-during-load behavior is preserved: a valid or
        // genuinely absent record still supplies its cursor while only the
        // poll is skipped (a blocked record applies nothing, so a later
        // operation must load it again — fail closed).
        if (
          trackers.get(sessionId) !== tracker
          || trackerStopped(tracker)
          || paused.has(sessionId)
          || loopSettling()
        ) {
          if (loaded.status === "valid") {
            tracker.cursor = loaded.cursor;
            tracker.checkpointLoaded = true;
          } else if (loaded.status === "absent") {
            tracker.cursor = undefined;
            tracker.checkpointLoaded = true;
          }
          return skippedResult(sessionId);
        }
        // Post-load revalidation: the poll may only run under the tuple that
        // was actually loaded. A join that rewrote the identity during the
        // await is caught here — the changed key is loaded in this same
        // operation, so no old cursor is ever polled under a new identity.
        // A transient re-resolution failure leaves checkpointLoaded false
        // (the retry must load the record again) and never resets the
        // previously committed cursor.
        let revalidated: CheckpointBinding;
        try {
          revalidated = config.resolveBinding(sessionId);
        } catch (err: unknown) {
          const reason = `effective binding could not be re-resolved after the checkpoint load: ${err instanceof Error ? err.message : String(err)}`;
          tracker.consecutiveErrors++;
          setBackoff(tracker);
          console.error(`[nexus-messaging] Session ${sessionId} ${reason}`);
          return { sessionId, fetched: 0, enqueued: 0, committed: false, held: false, blocked: false, skipped: false, polled: false, error: reason };
        }
        if (!sameCheckpointBinding(revalidated, binding)) {
          binding = revalidated;
          continue;
        }
        if (loaded.status === "blocked") {
          return blockTracker(sessionId, tracker, loaded.reason);
        }
        if (loaded.status === "valid") {
          tracker.cursor = loaded.cursor;
        } else {
          // "absent": a genuinely absent record for this binding key keeps the
          // cursor undefined → the legacy bootstrap initial poll (no --after).
          tracker.cursor = undefined;
        }
        tracker.checkpointLoaded = true;
        break;
      }
    }

    // Poll. The launch is pinned to exactly the loaded checkpoint tuple's
    // identity and server: local state rewritten under the load, before the
    // CLI child reads it, or while the poll is in flight can never make this
    // poll route as a different identity/server than the tuple the cursor
    // was loaded for (strict routing and proof checks stay in force).
    if (!trackerStopped(tracker)) tracker.state = "polling";
    let result: PollResult;
    try {
      result = await config.runtime.poll(sessionId, tracker.cursor, { agentId: binding.agentId, server: binding.server });
    } catch (err: unknown) {
      await handlePollError(sessionId, err);
      return {
        sessionId,
        fetched: 0,
        enqueued: 0,
        committed: false,
        held: false,
        blocked: false,
        skipped: false,
        polled: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (trackers.get(sessionId) !== tracker) {
      return skippedResult(sessionId);
    }
    tracker.lastPollAt = new Date().toISOString();
    tracker.consecutiveErrors = 0;
    // A stop that landed while the poll was in flight never resurrects the
    // tracker's stopped state (the settled delivery may still commit).
    if (!trackerStopped(tracker)) tracker.state = "polling";

    // Post-poll expiry estimation: if messages were received and TTL is known,
    // the server has reset the sliding window, so estimate new expiresAt
    if (result.messages.length > 0 && tracker.ttl !== null) {
      tracker.expiresAt = new Date(Date.now() + tracker.ttl * 1000);
    }

    // A poll completing while the session is paused holds its batch (and its
    // next cursor, bound to the tuple it was fetched under) for the release
    // instead of delivering immediately.
    if (paused.has(sessionId)) {
      holdBatch(tracker, binding, result.messages, result.nextCursor);
      return { sessionId, fetched: result.messages.length, enqueued: 0, committed: false, held: true, blocked: false, skipped: false, polled: true };
    }

    return attemptDelivery(sessionId, tracker, binding, result.messages, result.nextCursor, result.messages.length, true);
  }

  async function handlePollError(sessionId: string, err: unknown): Promise<void> {
    const tracker = trackers.get(sessionId);
    if (!tracker || paused.has(sessionId)) return;
    tracker.consecutiveErrors++;
    tracker.lastPollAt = new Date().toISOString();

    // A failing active poll whose work is settling during a stop must not
    // auto-rejoin or start any new CLI child, and must not resurrect state.
    if (loopSettling() || trackerStopped(tracker)) {
      console.error(`[nexus-messaging] Poll error for session ${sessionId} during shutdown (no auto-rejoin):`, err);
      if (!trackerStopped(tracker)) setBackoff(tracker);
      return;
    }

    if (
      config.autoRejoin &&
      loopState === "running" &&
      err instanceof RuntimeError &&
      (err.code === "session-expired" || err.code === "agent-not-in-session")
    ) {
      console.error(
        `[nexus-messaging] Session ${sessionId} error (${err.code}), attempting auto-rejoin`
      );
      try {
        const rejoinResult = await track(sessionId, () => config.runtime.join(sessionId));
        if (trackers.get(sessionId) !== tracker) return;
        // A successful same-binding rejoin PRESERVES the committed checkpoint
        // (supersedes the prior rejoin-reset contract): the next poll resumes
        // from the checkpoint cursor, not from undefined. A rejoin that changed
        // the effective server/identity/consumer is caught by the binding
        // re-resolution before the next fresh poll — the changed key is loaded
        // (or bootstrapped from a genuinely absent record) and the prior cursor
        // is never reused against the new source.
        tracker.consecutiveErrors = 0;
        if (!trackerStopped(tracker)) tracker.state = "polling";
        if (rejoinResult.expiresAt) {
          tracker.expiresAt = new Date(rejoinResult.expiresAt);
        }
        return;
      } catch (rejoinErr: unknown) {
        console.error(
          `[nexus-messaging] Auto-rejoin failed for session ${sessionId}:`,
          rejoinErr
        );
        tracker.consecutiveErrors++;
      }
    } else {
      console.error(
        `[nexus-messaging] Poll error for session ${sessionId}:`,
        err
      );
    }

    if (!trackerStopped(tracker)) setBackoff(tracker);
  }

  async function tick(): Promise<void> {
    if (loopState !== "running") return;

    const cycle = currentCycle++;

    // Renewal pass — scan ALL non-stopped/non-joining trackers regardless of skipUntilCycle.
    // This ensures backoff sessions blocked by skipUntilCycle are still reached for renewal.
    // When expiresAt is null, renewal is attempted as a self-healing path; on failure a
    // sentinel is written to prevent a tight retry loop on every subsequent tick.
    // The pass re-checks the loop state after every awaited renewal: a stop that
    // lands mid-pass prevents any further renewal (and the rest of the tick).
    // A blocked tracker may still renew (renewal is not delivery) — but a
    // successful renewal can never reset the fail-closed blocked state.
    const now = Date.now();
    for (const [sid, tracker] of trackers) {
      if (paused.has(sid) || tracker.state === "stopped" || tracker.state === "joining") continue;

      const outcome = await track(sid, () => attemptRenewal(config.runtime, sid, tracker, now, config.pollIntervalMs));
      if (loopState !== "running") return;
      if (outcome.attempted && !outcome.renewed) {
        console.warn(
          `[nexus-messaging] Renewal failed for session ${sid} (will still attempt poll):`,
          outcome.lastError
        );
      }
    }

    // No new polling/delivery work starts once the loop stopped mid-tick.
    if (loopState !== "running") return;

    // Compute eligible list AFTER the renewal pass so sessions reset from backoff
    // by a successful renew are included in the same tick's poll pass.
    const eligible: string[] = [];
    for (const [sessionId, tracker] of trackers) {
      if (!paused.has(sessionId) && tracker.skipUntilCycle <= cycle && tracker.state !== "stopped" && tracker.state !== "joining" && tracker.state !== "blocked") {
        eligible.push(sessionId);
      }
    }

    if (eligible.length > 0) {
      // Every consumer's delivery is a serialized operation; different
      // consumers still operate concurrently.
      await Promise.allSettled(
        eligible.map((sid) => serializeSession(sid, () => runDeliveryOperation(sid)))
      );
    }

    persistHealth(healthFile, { state: loopState, sessions: buildSessionsSnapshot() });
  }

  function buildSessionsSnapshot(): Record<string, SessionHealth> {
    const sessions: Record<string, SessionHealth> = {};
    for (const [sessionId, tracker] of trackers) {
      sessions[sessionId] = snapshotSession(sessionId, tracker);
    }
    return sessions;
  }

  function snapshotSession(sessionId: string, tracker: SessionTracker): SessionHealth {
    return {
      state: tracker.state,
      lastPollAt: tracker.lastPollAt,
      cursor: tracker.cursor,
      consecutiveErrors: tracker.consecutiveErrors,
      ...(tracker.blockedReason !== null ? { blockedReason: tracker.blockedReason } : {}),
    };
  }

  return {
    start(): void {
      if (loopState !== "idle" && loopState !== "stopped") return;
      loopState = "starting";
      const startGeneration = ++lifecycleGeneration;

      for (const sessionId of config.sessions) {
        trackers.set(sessionId, newTracker());
      }

      Promise.allSettled(
        config.sessions.map((sid) => track(sid, () => config.runtime.join(sid)))
      ).then((results) => {
        // A stop that landed during start invalidated this continuation.
        if (lifecycleGeneration !== startGeneration || (loopState !== "starting" && loopState !== "running")) return;
        for (let i = 0; i < results.length; i++) {
          const tracker = trackers.get(config.sessions[i]);
          if (!tracker) continue;
          const res = results[i];
          if (res.status === "rejected") {
            tracker.consecutiveErrors = 1;
            tracker.state = "backoff";
            tracker.skipUntilCycle = currentCycle + 2;
          } else {
            tracker.state = "polling";
            if (res.value.expiresAt) {
              tracker.expiresAt = new Date(res.value.expiresAt);
            }
          }
        }
        loopState = "running";
        tick();
        loopTimerId = setInterval(() => { tick(); }, config.pollIntervalMs);
        persistHealth(healthFile, { state: loopState, sessions: buildSessionsSnapshot() });
      });
    },

    async stop(): Promise<void> {
      if (loopState !== "starting" && loopState !== "running") return;
      loopState = "stopping";
      // Invalidate any stale start continuation (stop during start).
      lifecycleGeneration++;

      if (loopTimerId !== null) {
        clearInterval(loopTimerId);
        loopTimerId = null;
      }

      for (const tracker of trackers.values()) {
        tracker.state = "stopped";
      }

      // Drain in-flight polling/commit work to a settled state. This is a
      // plugin work drain — stop does not wait for OpenClaw event processing.
      const pending: Promise<unknown>[] = [];
      for (const work of inFlight.values()) pending.push(...work);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
        // Work registered after the snapshot (queued chain continuations) is
        // re-drained; each queued operation no-ops because it re-checks state.
        const followUp: Promise<unknown>[] = [];
        for (const work of inFlight.values()) followUp.push(...work);
        if (followUp.length > 0) await Promise.allSettled(followUp);
      }

      // Settling work (an enqueue or save that failed, a checkpoint load that
      // returned blocked during the drain) can never leave a tracker in
      // backoff/blocked: stop reports every remaining tracker as stopped.
      for (const tracker of trackers.values()) {
        tracker.state = "stopped";
      }

      loopState = "stopped";
      persistHealth(healthFile, { state: loopState, sessions: buildSessionsSnapshot() });
    },

    addSession(sessionId: string): void {
      if (trackers.has(sessionId) || paused.has(sessionId)) return;
      const tracker = newTracker();
      trackers.set(sessionId, tracker);

      if (loopState === "running") {
        tracker.state = "joining";
        track(sessionId, () => config.runtime.join(sessionId)).then((result) => {
          // A stop (or full lifecycle change) that landed during the join
          // invalidates this continuation — no post-stop state resurrection.
          if (trackers.get(sessionId) !== tracker || loopState !== "running") return;
          tracker.state = "polling";
          if (result.expiresAt) {
            tracker.expiresAt = new Date(result.expiresAt);
          }
        }).catch(() => {
          if (trackers.get(sessionId) !== tracker || loopState !== "running") return;
          tracker.consecutiveErrors++;
          tracker.skipUntilCycle = currentCycle + 2;
          tracker.state = "backoff";
        });
      }

      persistHealth(healthFile, { state: loopState, sessions: buildSessionsSnapshot() });
    },

    removeSession(sessionId: string): void {
      // Records (checkpoint state) are deliberately never deleted; only the
      // in-memory tracker (and its held buffer) goes away. A later same-binding
      // re-add reloads the retained checkpoint.
      trackers.delete(sessionId);
      persistHealth(healthFile, { state: loopState, sessions: buildSessionsSnapshot() });
    },

    async pauseSession(sessionId: string): Promise<() => Promise<void>> {
      paused.set(sessionId, (paused.get(sessionId) ?? 0) + 1);
      // Drain existing polls/renewals/joins/delivery operations; no new background work can start.
      while (inFlight.get(sessionId)?.size) await Promise.allSettled([...inFlight.get(sessionId)!]);
      let released = false;
      return () => {
        if (released) return Promise.resolve();
        released = true;
        const count = (paused.get(sessionId) ?? 1) - 1;
        if (count) { paused.set(sessionId, count); return Promise.resolve(); }
        paused.delete(sessionId);
        const tracker = trackers.get(sessionId);
        const held = tracker?.heldBatch;
        if (tracker && held) {
          // Release-time delivery is asynchronous: the release returns a
          // Promise<void> that callers await (leave-failure delivery preserves
          // the buffered messages through the serialized admission path).
          return deliverHeldBuffer(sessionId, tracker).then(() => undefined, () => undefined);
        }
        return Promise.resolve();
      };
    },

    async forcePoll(sessionId?: string): Promise<ForcePollResult> {
      let targets: string[];
      if (sessionId !== undefined) {
        if (!trackers.has(sessionId)) {
          return { polled: [], messagesReceived: 0, messagesEnqueued: 0, committed: [], results: [] };
        }
        targets = [sessionId];
      } else {
        targets = [...trackers.keys()];
      }

      if (targets.length === 0) {
        return { polled: [], messagesReceived: 0, messagesEnqueued: 0, committed: [], results: [] };
      }

      for (const sid of targets) {
        const tracker = trackers.get(sid);
        if (tracker) {
          tracker.skipUntilCycle = 0;
        }
      }

      // Filter out sessions still joining (join not yet completed) and paused ones.
      const ready = targets.filter((sid) => {
        const t = trackers.get(sid);
        return t && !paused.has(sid) && t.state !== "joining";
      });

      if (ready.length === 0) {
        return { polled: [], messagesReceived: 0, messagesEnqueued: 0, committed: [], results: [] };
      }

      // The forced poll delivers through the same serialized per-consumer path
      // as the periodic tick: no interleaved polls, no double enqueue, no
      // out-of-order commits.
      const settled = await Promise.allSettled(
        ready.map((sid) => serializeSession(sid, () => runDeliveryOperation(sid)))
      );

      const polled: string[] = [];
      const committed: string[] = [];
      let messagesReceived = 0;
      let messagesEnqueued = 0;
      const results: SessionDeliveryResult[] = [];

      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i];
        const sid = ready[i];
        if (outcome.status === "rejected") {
          results.push({
            sessionId: sid,
            fetched: 0,
            enqueued: 0,
            committed: false,
            held: false,
            blocked: false,
            skipped: false,
            polled: false,
            error: `delivery operation failed: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
          });
          continue;
        }
        const result = outcome.value;
        results.push(result);
        // `messagesReceived` keeps meaning FETCHED messages — only messages
        // newly fetched in THIS forced poll count (held/save retries fetch
        // nothing). `messagesEnqueued` counts only new admissions (a save-only
        // retry re-admits nothing). `polled` lists only sessions that actually
        // issued a fresh poll — blocked and no-poll consumers are never in it.
        messagesReceived += result.fetched;
        messagesEnqueued += result.enqueued;
        if (result.polled) polled.push(sid);
        if (result.committed) committed.push(sid);
      }

      return { polled, messagesReceived, messagesEnqueued, committed, results };
    },

    getHealth(): ServiceHealth {
      const health: ServiceHealth = { state: loopState, sessions: buildSessionsSnapshot() };
      persistHealth(healthFile, health);
      return health;
    },
  };
}

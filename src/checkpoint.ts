import { createHash } from "node:crypto";

/**
 * Per-consumer delivery checkpoint persisted through the OpenClaw retained
 * keyed store (`api.runtime.state.openKeyedStoreV2`, `retention: "retained"`).
 *
 * The checkpoint records delivery *admission* (an `enqueueSystemEvent` that
 * returned `true`, or a batch deliberately emptied by the self/system filter),
 * never a mere poll. It is bound to the effective server URL (including path,
 * resolved through the same runtime strict routing used for polls), the
 * effective local Nexus identity, the Nexus session id, and the resolved
 * OpenClaw consumer. The committed cursor is a decimal ASCII digit string
 * (the server's own `after` grammar; never converted to an integer, so
 * large digit strings stay exact). Invalid, unreadable, unknown-version,
 * nondecimal-cursor, or binding-mismatched records fail closed: that
 * consumer's automatic delivery
 * is blocked — never bootstrapped from the untrusted record. Only a genuinely
 * absent record (nothing stored at the derived key for the current binding)
 * permits the legacy bootstrap. Records are never deleted by the plugin and
 * no TTL/maxEntries options are passed (retained-store contract).
 */

export const CHECKPOINT_RECORD_VERSION = 1;

const NAMESPACE = "delivery-checkpoints";

/**
 * Cursor grammar, matching the server's `after` validation (src/routes/
 * session.ts): a nonempty ASCII decimal digit string. No integer conversion
 * (arbitrarily large digit strings stay valid — no precision loss); signs,
 * decimal points, exponents, prefixes, and whitespace/newlines are invalid.
 */
const DECIMAL_CURSOR_PATTERN = /^[0-9]+$/;

export interface CheckpointBinding {
  /** Effective server URL including path, normalized (strict-routing-resolved). */
  server: string;
  /** Effective local Nexus identity used for polls on this session. */
  agentId: string;
  /** Nexus session id. */
  sessionId: string;
  /** Resolved OpenClaw delivery session key (consumer). */
  consumerKey: string;
  /** Owner agent id derived from the consumer key, or null when it identifies no agent. */
  consumerAgentId: string | null;
}

export interface CheckpointRecord {
  v: typeof CHECKPOINT_RECORD_VERSION;
  server: string;
  agentId: string;
  sessionId: string;
  consumerKey: string;
  consumerAgentId: string | null;
  cursor: string;
}

export type CheckpointLoadResult =
  | { status: "valid"; cursor: string }
  | { status: "absent" }
  | { status: "blocked"; reason: string };

export interface CheckpointStoreHandle {
  /**
   * Loads and validates the checkpoint record for a binding.
   * Fail-closed: unreadable/corrupted/unknown-version/binding-mismatched
   * records (and read/open failures) return "blocked", never a cursor.
   */
  load(binding: CheckpointBinding): Promise<CheckpointLoadResult>;
  /**
   * Persists the committed cursor for a binding. Throws on failure; the
   * caller holds the admitted-but-uncommitted state and retries the save only.
   */
  save(binding: CheckpointBinding, cursor: string): Promise<void>;
  /** Set when the retained state capability is unavailable; delivery stays blocked. */
  readonly unavailableReason?: string;
}

/** Backing-store operations shared by the host store and test backings. */
export interface CheckpointBacking {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown): Promise<void>;
}

export function deriveCheckpointKey(binding: CheckpointBinding): string {
  const canonical = JSON.stringify({
    server: binding.server,
    agentId: binding.agentId,
    sessionId: binding.sessionId,
    consumerKey: binding.consumerKey,
    consumerAgentId: binding.consumerAgentId,
  });
  return `cp1-${createHash("sha256").update(canonical).digest("hex")}`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecordShape(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bindingOf(record: Record<string, unknown>): CheckpointBinding | null {
  if (
    typeof record.server !== "string" || typeof record.agentId !== "string"
    || typeof record.sessionId !== "string" || typeof record.consumerKey !== "string"
    || (typeof record.consumerAgentId !== "string" && record.consumerAgentId !== null)
  ) {
    return null;
  }
  return {
    server: record.server,
    agentId: record.agentId,
    sessionId: record.sessionId,
    consumerKey: record.consumerKey,
    consumerAgentId: record.consumerAgentId as string | null,
  };
}

function sameBinding(a: CheckpointBinding, b: CheckpointBinding): boolean {
  return a.server === b.server && a.agentId === b.agentId && a.sessionId === b.sessionId
    && a.consumerKey === b.consumerKey && a.consumerAgentId === b.consumerAgentId;
}

/** Structural binding equality — used to detect an effective-binding change before a fresh poll. */
export function sameCheckpointBinding(a: CheckpointBinding, b: CheckpointBinding): boolean {
  return sameBinding(a, b);
}

/** Creates a checkpoint store over an injectable backing (host store or test memory). */
export function createCheckpointStoreFromBacking(
  backing: CheckpointBacking,
): CheckpointStoreHandle {
  return {
    async load(binding: CheckpointBinding): Promise<CheckpointLoadResult> {
      const key = deriveCheckpointKey(binding);
      let raw: unknown;
      try {
        raw = await backing.lookup(key);
      } catch (err: unknown) {
        return {
          status: "blocked",
          reason: `checkpoint record could not be read for session ${binding.sessionId} (consumer ${binding.consumerKey}): ${describeError(err)}`,
        };
      }
      // Only a genuinely absent record (the store returns undefined) may
      // bootstrap; a persisted null is a corrupted record and blocks.
      if (raw === undefined) return { status: "absent" };
      if (raw === null) {
        return { status: "blocked", reason: `checkpoint record for session ${binding.sessionId} is corrupted (null record)` };
      }
      if (!isRecordShape(raw)) {
        return { status: "blocked", reason: `checkpoint record for session ${binding.sessionId} is corrupted (not a record object)` };
      }
      if (raw.v !== CHECKPOINT_RECORD_VERSION) {
        return { status: "blocked", reason: `checkpoint record for session ${binding.sessionId} has unsupported version ${JSON.stringify(raw.v)}` };
      }
      if (typeof raw.cursor !== "string" || !DECIMAL_CURSOR_PATTERN.test(raw.cursor)) {
        return { status: "blocked", reason: `checkpoint record for session ${binding.sessionId} is corrupted (invalid cursor)` };
      }
      const stored = bindingOf(raw);
      if (!stored) {
        return { status: "blocked", reason: `checkpoint record for session ${binding.sessionId} is corrupted (invalid binding)` };
      }
      if (!sameBinding(stored, binding)) {
        return {
          status: "blocked",
          reason: `checkpoint record for session ${binding.sessionId} is bound to server ${stored.server}, identity ${stored.agentId}, consumer ${stored.consumerKey} and does not match the current binding (server ${binding.server}, identity ${binding.agentId}, consumer ${binding.consumerKey})`,
        };
      }
      return { status: "valid", cursor: raw.cursor };
    },

    async save(binding: CheckpointBinding, cursor: string): Promise<void> {
      const record: CheckpointRecord = {
        v: CHECKPOINT_RECORD_VERSION,
        server: binding.server,
        agentId: binding.agentId,
        sessionId: binding.sessionId,
        consumerKey: binding.consumerKey,
        consumerAgentId: binding.consumerAgentId,
        cursor,
      };
      await backing.register(deriveCheckpointKey(binding), record);
    },
  };
}

/**
 * Opens the retained checkpoint store from the plugin runtime state API.
 * Feature-detected: when `openKeyedStoreV2` is unavailable, or the retained
 * open fails, the returned handle blocks every load/save (fail-closed — no
 * ephemeral/no-checkpoint fallback) and carries the diagnostic.
 */
export function createCheckpointStore(stateApi: unknown): CheckpointStoreHandle {
  const open = (stateApi as { openKeyedStoreV2?: unknown } | undefined | null)?.openKeyedStoreV2;
  if (typeof open !== "function") {
    return blockedCheckpointStore("checkpoint state capability (api.runtime.state.openKeyedStoreV2) is unavailable");
  }
  let backing: CheckpointBacking;
  try {
    const store = (open as (options: { namespace: string; retention: "retained" }) => CheckpointBacking).call(
      stateApi,
      { namespace: NAMESPACE, retention: "retained" },
    );
    backing = store;
  } catch (err: unknown) {
    return blockedCheckpointStore(`retained checkpoint store could not be opened: ${describeError(err)}`);
  }
  return createCheckpointStoreFromBacking(backing);
}

/** A handle that blocks every load/save with the given diagnostic (fail-closed). */
export function blockedCheckpointStore(reason: string): CheckpointStoreHandle {
  return {
    unavailableReason: reason,
    async load() { return { status: "blocked", reason }; },
    async save() { throw new Error(reason); },
  };
}

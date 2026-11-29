import { parseConfig, discoverLocalSessions, type NexusSessionConfig } from "./src/config.js";
import { createRuntime, type Runtime, type Message } from "./src/runtime.js";
import { createServiceLoop, type DeliveryFunnelOutcome } from "./src/service-loop.js";
import { blockedCheckpointStore, createCheckpointStore, type CheckpointBinding, type CheckpointStoreHandle } from "./src/checkpoint.js";
import { registerTools } from "./src/tools.js";
import { registerSlashCommands, registerCliCommands } from "./src/commands.js";
import { reverseAliasLookup } from "./src/aliases.js";

/**
 * Resolve the delivery session key for a Nexus session.
 *
 * Supports three modes via session config deliverTo:
 *   1. deliverTo.sessionKey — literal key (e.g. "agent:main:telegram:dm:12345")
 *   2. deliverTo.channel + deliverTo.peer — resolved via resolveAgentRoute
 *   3. (none) — falls back to the plugin-level agentSessionKey
 *
 * With allowRuntime false, mode 2 is skipped (returns null) so callers that
 * run inside register() never read api.runtime.
 */
function resolveDeliverySessionKey(
  sessionConfig: NexusSessionConfig | undefined,
  api: any,
  allowRuntime = true,
): string | null {
  const deliverTo = sessionConfig?.deliverTo;
  if (!deliverTo) return null;

  // Mode 1: literal session key
  if (typeof deliverTo.sessionKey === "string" && deliverTo.sessionKey.trim()) {
    return deliverTo.sessionKey.trim();
  }

  // Mode 2: channel + peer → resolveAgentRoute
  if (allowRuntime && typeof deliverTo.channel === "string" && deliverTo.peer) {
    try {
      const resolveRoute = api.runtime?.channel?.routing?.resolveAgentRoute;
      if (typeof resolveRoute === "function") {
        const route = resolveRoute({
          cfg: api.config,
          channel: deliverTo.channel,
          peer: deliverTo.peer,
        });
        if (route?.sessionKey) return route.sessionKey;
      }
    } catch {
      // fall through to null
    }
  }

  return null;
}

/**
 * Extract the agent id from a session key of the form `agent:<agentId>:<mainKey>`
 * (e.g. "agent:main:telegram:dm:12345" → "main"). Returns null for keys that
 * identify no agent (e.g. "global").
 */
function agentIdFromSessionKey(sessionKey: string): string | null {
  const match = /^agent:([^:]+)(?::|$)/.exec(sessionKey);
  return match ? match[1]! : null;
}

/**
 * Resolve the fallback delivery agent id.
 *
 * Legacy config first, unchanged: the `agents.list` entry marked `default`,
 * else the first entry, else "main". When no legacy list is present and the
 * modern `agents.entries` map contains exactly one configured agent, that
 * unambiguous entry's key is used. Ambiguous modern configs (multiple entries,
 * no legacy list) keep the existing "main" fallback — no owner-selection chain
 * through `agents.defaults.systemAgent` or `heartbeat.agentId` is introduced.
 */
function resolveFallbackAgentId(cfg: unknown): string {
  const agents = (cfg as any)?.agents;
  const list = Array.isArray(agents?.list) ? agents.list : [];
  if (list.length > 0) {
    const defaultAgent = list.find((a: any) => a?.default);
    const id = defaultAgent?.id ?? list[0]?.id;
    if (typeof id === "string" && id) return id;
  }
  const entries = agents?.entries;
  if (list.length === 0 && entries && typeof entries === "object" && !Array.isArray(entries)) {
    const keys = Object.keys(entries);
    if (keys.length === 1) return keys[0]!;
  }
  return "main";
}

/**
 * Build the startup heartbeat warning for one delivery-key agent, or null when
 * the effective recurring cadence for that agent is enabled.
 *
 * Per-agent `agents.entries.<id>.heartbeat` blocks are exclusive: only those
 * agents run heartbeats. A block's own `every` takes precedence; a block
 * without `every` inherits `agents.defaults.heartbeat.every` (OpenClaw merges
 * the defaults with the per-agent override). Without any block, the effective
 * cadence comes from `agents.defaults.heartbeat`. A cadence is disabled when
 * the effective `every` resolves to a zero duration (`0`, `0m`, `0s`, `0h`,
 * `0d`, …). The warning distinguishes a disabled recurring cadence from
 * event-wake availability (a targeted event-driven wake can still run one
 * agent turn) — it never claims messages will remain unprocessed.
 */
const ZERO_CADENCE_PATTERN = /^(?:0+(?:\.0+)?(?:ms|s|m|h|d)?)+$/i;

function isZeroCadenceEvery(value: unknown): value is string {
  return typeof value === "string" && ZERO_CADENCE_PATTERN.test(value.trim());
}

function heartbeatWarningMessage(cfg: unknown, agentId: string, sessionKey: string): string | null {
  const agents = (cfg as any)?.agents;
  const entries = agents?.entries && typeof agents.entries === "object" && !Array.isArray(agents.entries)
    ? (agents.entries as Record<string, any>)
    : {};
  const agentEntry = entries[agentId];
  const agentBlock = agentEntry && typeof agentEntry === "object" && agentEntry.heartbeat && typeof agentEntry.heartbeat === "object"
    ? agentEntry.heartbeat
    : undefined;
  const defaults = agents?.defaults?.heartbeat && typeof agents.defaults.heartbeat === "object"
    ? agents.defaults.heartbeat
    : undefined;
  const suffix = " Messages are enqueued, but the recurring cadence will not process them until " +
    "the agent's next turn; event-driven wakes may still run a turn.";
  if (agentBlock) {
    if (isZeroCadenceEvery(agentBlock.every)) {
      return `[nexus-messaging] Heartbeat: agent "${agentId}" (delivery key ${sessionKey}) has its ` +
        `recurring heartbeat cadence disabled (agents.entries.${agentId}.heartbeat.every: "${agentBlock.every}").` + suffix;
    }
    if ((agentBlock.every === undefined || agentBlock.every === null) && isZeroCadenceEvery(defaults?.every)) {
      return `[nexus-messaging] Heartbeat: agent "${agentId}" (delivery key ${sessionKey}) has its ` +
        `recurring heartbeat cadence disabled (agents.entries.${agentId}.heartbeat inherits ` +
        `agents.defaults.heartbeat.every: "${defaults.every}").` + suffix;
    }
    return null;
  }
  const coveredElsewhere = Object.entries(entries).some(
    ([id, entry]) => id !== agentId && entry && typeof entry === "object" && entry.heartbeat && typeof entry.heartbeat === "object"
  );
  if (coveredElsewhere) {
    return `[nexus-messaging] Heartbeat: agent "${agentId}" (delivery key ${sessionKey}) is not covered by ` +
      `any heartbeat block (other agents declare exclusive agents.entries.*.heartbeat blocks).` + suffix;
  }
  if (isZeroCadenceEvery(defaults?.every)) {
    return `[nexus-messaging] Heartbeat: agent "${agentId}" (delivery key ${sessionKey}) has its ` +
      `recurring heartbeat cadence disabled (agents.defaults.heartbeat.every: "${defaults.every}").` + suffix;
  }
  return null;
}

/**
 * NexusMessaging plugin for OpenClaw.
 *
 * Exported as a plain function — OpenClaw desestrutura `register` do default
 * export e chama como função standalone (sem bind), então usar `this` não
 * funciona. Seguir o padrão dos plugins stock (ex: device-pair).
 *
 * Config validation: OpenClaw já valida contra o JSON Schema do manifest
 * (openclaw.plugin.json) antes de chamar register. O parseConfig aqui aplica
 * defaults e tipagem TypeScript.
 */
export default function register(api: any): void {
  const config = parseConfig(api.pluginConfig);

  const runtime: Runtime = createRuntime(config);

  // Auto-discover sessions from nexus.sh local data directory.
  // Config sessions have priority; discovered sessions are added on top.
  const discoveredSessions = discoverLocalSessions(config.sessions);
  const allSessions = [...config.sessions, ...discoveredSessions];

  if (discoveredSessions.length > 0) {
    api.logger.info(
      `[nexus-messaging] Discovered ${discoveredSessions.length} session(s) from local data: ` +
        discoveredSessions.map((s) => s.label ?? s.id.slice(0, 8)).join(", ")
    );
  }

  // Resolve the agent's main session key for system event injection.
  // The session key format is "agent:<agentId>:<mainKey>" (e.g. "agent:main:main").
  // We resolve it from the config so events land in the correct agent session.
  let agentSessionKey: string;
  try {
    const cfg = api.config;
    const agentId = resolveFallbackAgentId(cfg);
    const mainKey = cfg?.session?.mainKey ?? "main";

    if (cfg?.session?.scope === "global") {
      agentSessionKey = "global";
    } else {
      agentSessionKey = `agent:${agentId}:${mainKey}`;
    }
  } catch {
    agentSessionKey = "agent:main:main";
  }

  api.logger.info(
    `[nexus-messaging] Plugin loaded — agent: ${config.agentName}, ` +
      `url: ${config.url}, sessions: ${allSessions.length} (${config.sessions.length} config + ${discoveredSessions.length} discovered), ` +
      `pollInterval: ${config.pollIntervalMs}ms, autoRejoin: ${config.autoRejoin}, ` +
      `sessionKey: ${agentSessionKey}`
  );

  // Startup heartbeat diagnosis for the actual delivery-key agents: the
  // fallback key and any configured deliverTo keys that identify an agent.
  // register() diagnoses the keys known without the runtime; channel-routed
  // deliverTo keys need api.runtime and are diagnosed at service start.
  const diagnosedKeys = new Set<string>();
  function diagnoseHeartbeat(allowRuntime: boolean): void {
    const diagnosisKeys = new Set<string>([agentSessionKey]);
    for (const sessionConfig of allSessions) {
      const key = resolveDeliverySessionKey(sessionConfig, api, allowRuntime);
      if (key) diagnosisKeys.add(key);
    }
    for (const sessionKey of diagnosisKeys) {
      if (diagnosedKeys.has(sessionKey)) continue;
      diagnosedKeys.add(sessionKey);
      const keyAgentId = agentIdFromSessionKey(sessionKey);
      if (!keyAgentId) continue;
      const warning = heartbeatWarningMessage(api.config, keyAgentId, sessionKey);
      if (warning) api.logger.warn(warning);
    }
  }
  diagnoseHeartbeat(false);

  if (allSessions.length === 0) {
    api.logger.warn(
      "[nexus-messaging] No sessions found. Add sessions to config or join via nexus.sh / nexus_join tool."
    );
  }

  // Retained, fail-closed delivery checkpoint store. When the state capability
  // is unavailable, every consumer's automatic delivery stays blocked (no
  // ephemeral/no-checkpoint fallback) and the diagnostic is surfaced once.
  // Opened by the service start, never in register(): OpenClaw's
  // "cli-metadata" and "setup-only" loads throw on any api.runtime access,
  // which would abort registration and hide the CLI commands. A throwing
  // capability lookup is treated like a missing capability (blocked, logged once).
  let checkpointStore: CheckpointStoreHandle | undefined;
  function openCheckpoint(): CheckpointStoreHandle {
    if (checkpointStore) return checkpointStore;
    try {
      checkpointStore = createCheckpointStore(api.runtime?.state);
    } catch (err) {
      checkpointStore = blockedCheckpointStore(
        `checkpoint state capability lookup failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (checkpointStore.unavailableReason !== undefined) {
      api.logger.error(
        `[nexus-messaging] Automatic delivery is blocked — the delivery checkpoint store is unavailable: ${checkpointStore.unavailableReason}`
      );
    }
    return checkpointStore;
  }
  const checkpoint: CheckpointStoreHandle = {
    load: (binding) => openCheckpoint().load(binding),
    save: (binding, cursor) => openCheckpoint().save(binding, cursor),
  };

  function resolveDeliveryConsumer(sessionId: string): { sessionKey: string; ownerAgentId: string | null } {
    const sessionConfig = allSessions.find((s) => s.id === sessionId);
    const sessionKey = resolveDeliverySessionKey(sessionConfig, api) ?? agentSessionKey;
    return { sessionKey, ownerAgentId: agentIdFromSessionKey(sessionKey) };
  }

  // Checkpoint binding: effective server (including path, through the same
  // strict routing used for polls — config.url/agentName alone are not the
  // binding), effective local identity, session id, and resolved consumer.
  // Throws (e.g. strict server-binding mismatch) → the consumer is blocked.
  function resolveBinding(sessionId: string): CheckpointBinding {
    const { server, agentId } = runtime.resolveEffectiveBinding(sessionId);
    const { sessionKey, ownerAgentId } = resolveDeliveryConsumer(sessionId);
    return {
      server,
      agentId,
      sessionId,
      consumerKey: sessionKey,
      consumerAgentId: ownerAgentId,
    };
  }

  /**
   * The per-session delivery funnel — the single admission path shared by every
   * automatic delivery surface (service-loop tick, forcePoll, pause-release
   * buffer). Messages from the server ("system") and from the plugin's own
   * agentName are filtered out; peer messages are delivered unchanged with one
   * enqueue per Nexus session/batch (each addressed to its own resolved
   * delivery key, never a merged multi-session event), carrying stable batch
   * identity (binding + message ids/cursors) and preserving raw message text
   * and JSON verbatim.
   *
   * Admission is verifiable: exactly `enqueueSystemEvent === true` admits (a
   * batch deliberately emptied by the filter counts as deliberate filtering).
   * `false`, a throw, or an absent API is a delivery error carried in the
   * outcome — the service loop holds the batch and enters error handling; the
   * old warn-and-drop / swallow-and-continue behaviors are gone.
   */
  async function deliverSessionMessages(
    sessionId: string,
    messages: Message[],
    binding: CheckpointBinding,
  ): Promise<DeliveryFunnelOutcome> {
    const deliverable = messages.filter((m) => m.agentId !== "system" && m.agentId !== config.agentName);
    const skipped = messages.length - deliverable.length;
    api.logger.info(
      `[nexus-messaging] ${messages.length} message(s) from session ${sessionId}` +
        (skipped > 0 ? ` (${skipped} system/self, skipped)` : "")
    );

    if (deliverable.length === 0) {
      // Deliberate self/system filtering: counts as committed progress without enqueue.
      return { admitted: true, deliverable: 0, enqueued: 0 };
    }

    const system = api.runtime?.system;
    const enqueue = system?.enqueueSystemEvent;
    if (typeof enqueue !== "function") {
      const error = "Cannot deliver messages — enqueueSystemEvent not available in runtime";
      api.logger.warn(`[nexus-messaging] ${error}`);
      return { admitted: false, deliverable: deliverable.length, enqueued: 0, error };
    }

    // The enqueue destination is the FROZEN binding tuple's consumer (the key
    // the batch was fetched/bound under), never a re-resolved destination —
    // the batch settles against exactly the consumer it was admitted for.
    const deliveryKey = binding.consumerKey;
    const ownerAgentId = binding.consumerAgentId;
    const label = reverseAliasLookup(sessionId) ?? sessionId.slice(0, 8);

    const lines: string[] = [];
    for (const m of deliverable) {
      lines.push(`${m.agentId}: ${m.text}`);
      if (m.json !== undefined) {
        lines.push(`${m.agentId} (json): ${JSON.stringify(m.json)}`);
      }
    }
    const header = deliverable.length === 1
      ? `[NexusMessaging:${label}] New message (session: ${sessionId})`
      : `[NexusMessaging:${label}] ${deliverable.length} new messages (session: ${sessionId})`;
    // Stable batch identity (binding + message ids/cursors) so two deliveries
    // with identical text remain distinguishable.
    const identity = `[nexus batch] session=${sessionId} server=${binding.server} identity=${binding.agentId} consumer=${deliveryKey} messages=${deliverable.map((m) => `${m.id}@${m.cursor}`).join(",")}`;
    const eventText = `${header}\n${lines.join("\n")}\n${identity}`;

    const instruction =
      "📬 You have new NexusMessaging messages. Read your MESSAGING.md for how to handle them.\n\n";

    // Enqueue owner: derived from the resolved delivery session key — never a
    // guessed default owner. An explicit deliverTo key that belongs to another
    // agent gets that agent's id; keys that identify no agent (e.g. "global")
    // omit the option. contextKey is preserved.
    let admitted: boolean;
    try {
      admitted = enqueue(instruction + eventText, {
        sessionKey: deliveryKey,
        contextKey: `nexus:${sessionId}`,
        ...(ownerAgentId ? { agentId: ownerAgentId } : {}),
      }) === true;
    } catch (err: unknown) {
      return {
        admitted: false,
        deliverable: deliverable.length,
        enqueued: 0,
        deliveryKey,
        error: `enqueueSystemEvent threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (admitted !== true) {
      return {
        admitted: false,
        deliverable: deliverable.length,
        enqueued: 0,
        deliveryKey,
        error: "enqueueSystemEvent did not admit the event (returned a non-true result)",
      };
    }

    api.logger.info(
      `[nexus-messaging] Enqueued batch: ${deliverable.length} message(s) from session ${sessionId} (key: ${deliveryKey})`
    );

    return { admitted: true, deliverable: deliverable.length, enqueued: deliverable.length, deliveryKey };
  }

  /**
   * Heartbeat wake, best-effort, requested by the service loop only after the
   * delivery checkpoint commit: the supported requestHeartbeat API when
   * available, falling back to the deprecated requestHeartbeatNow alias.
   */
  function requestWake(sessionKey: string): void {
    const system = api.runtime?.system;
    const requestHeartbeat = system?.requestHeartbeat;
    const requestHeartbeatNow = system?.requestHeartbeatNow;
    if (typeof requestHeartbeat === "function") {
      requestHeartbeat({
        source: "other",
        intent: "immediate",
        reason: "nexus-messaging: new messages delivered",
        sessionKey,
      });
    } else if (typeof requestHeartbeatNow === "function") {
      requestHeartbeatNow({
        source: "other",
        intent: "immediate",
        reason: "nexus-messaging: new messages delivered",
        sessionKey,
      });
    }
    // API absence is a silent no-op; a throw propagates to the service loop,
    // which logs it as best-effort without undoing or blocking admission.
  }

  const serviceLoop = createServiceLoop({
    runtime,
    sessions: allSessions.map((s: { id: string }) => s.id),
    pollIntervalMs: config.pollIntervalMs,
    autoRejoin: config.autoRejoin,
    agentName: config.agentName,
    checkpoint,
    resolveBinding,
    onMessage: deliverSessionMessages,
    onWake: requestWake,
  });

  registerTools(api, runtime, serviceLoop);
  registerSlashCommands(api, runtime, serviceLoop);
  registerCliCommands(api, runtime, serviceLoop, config);

  api.registerService({
    id: "nexus-messaging",
    start: () => {
      api.logger.info("[nexus-messaging] Service starting");
      diagnoseHeartbeat(true);
      openCheckpoint();
      serviceLoop.start();
    },
    stop: async () => {
      api.logger.info("[nexus-messaging] Service stopping");
      // Drain the loop's in-flight poll/commit work first, then dispose the
      // runtime's private wrapper directory (ownership-scoped; never another
      // runtime's). A later restart creates a fresh wrapper.
      await serviceLoop.stop();
      await runtime.dispose();
    },
  });
}

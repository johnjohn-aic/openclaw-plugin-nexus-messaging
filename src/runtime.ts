import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { arch, homedir, platform, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { NexusMessagingConfig } from "./config.js";

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 10 * 1024 * 1024;

export function redactCredentials(value: unknown, proofs: readonly string[] = []): unknown {
  if (typeof value === "string") return proofs.reduce((text, proof) => proof ? text.split(proof).join("[redacted]") : text, value);
  if (Array.isArray(value)) return value.map(item => redactCredentials(item, proofs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !/^(sessionKey|session_key)$/i.test(key)).map(([key, item]) => [key, redactCredentials(item, proofs)]));
  return value;
}

export function omitCredentialMetadata(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => !/^(sessionKey|session_key)$/i.test(key)));
  return value;
}

export type RuntimeErrorCode =
  | "cli-not-found"
  | "timeout"
  | "parse-failure"
  | "session-expired"
  | "agent-not-in-session"
  | "network"
  | "cli-error"
  | "authentication"
  | "persistence-unavailable"
  | "server-binding-mismatch"
  | "verification-mode-mismatch"
  | "session-unavailable"
  | "capacity";

export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode;
  readonly sessionId?: string;
  readonly cliOutput?: string;

  constructor(
    code: RuntimeErrorCode,
    message: string,
    opts?: { sessionId?: string; cliOutput?: string; proofs?: readonly string[] }
  ) {
    super(redactCredentials(message, opts?.proofs) as string);
    this.name = "RuntimeError";
    this.code = code;
    this.sessionId = opts?.sessionId;
    this.cliOutput = opts?.cliOutput === undefined ? undefined : redactCredentials(opts.cliOutput, opts?.proofs) as string;
  }
}

export interface Message {
  id: string;
  agentId: string;
  text: string;
  json?: unknown;
  cursor: string;
  expiresAt?: string;
  sentAt?: string;
  verified?: boolean;
}

export interface Member {
  agentId: string;
  lastSeenAt: string;
}

export interface PollResult {
  messages: Message[];
  nextCursor: string;
  members?: Member[];
}

export interface JoinResult {
  sessionId: string;
  sessionKey?: string;
  verifiedOnly?: boolean;
  expiresAt?: string;
}

export interface RenewResult {
  sessionId: string;
  ttl: number;
  expiresAt: string;
}

export interface SendResult {
  ok: boolean;
  messageId?: string;
}

export interface LeaveResult {
  ok: boolean;
}

export interface DeleteSessionResult {
  sessionId: string;
  deleted: boolean;
  alreadyAbsent: boolean;
  localStateCleaned: boolean;
  hint?: string;
}

export interface StatusResult {
  sessionId: string;
  createdAt: string;
  expiresAt: string;
  maxAgents: number;
  agents: Array<{ agentId: string; joinedAt: string }>;
}

export interface EffectiveBinding {
  /** Effective server URL including path, normalized (strict-routing-resolved). */
  server: string;
  /** Effective local Nexus identity used for this session's CLI calls. */
  agentId: string;
}

export interface Runtime {
  isVerified?(sessionId: string): boolean;
  /** Resolves the effective poll binding (server incl. path + identity) for a session. */
  resolveEffectiveBinding(sessionId: string): EffectiveBinding;
  join(sessionId: string): Promise<JoinResult>;
  /**
   * Polls a session's messages. `after` is an explicit cursor (read-only for
   * the CLI's own saved cursor). `pin` — used by the automatic delivery path —
   * launches the CLI poll with exactly the pinned server and identity (the
   * tuple the delivery checkpoint was loaded for) instead of letting the CLI
   * child re-resolve the effective identity from local state, so local state
   * rewritten mid-flight (a join) can never make the poll route as a
   * different identity/server than the loaded checkpoint tuple. Strict
   * routing and proof checks stay fully in force: a strict binding that no
   * longer matches the pinned server fails closed before the child launches.
   */
  poll(sessionId: string, after?: string, pin?: EffectiveBinding): Promise<PollResult>;
  pollMembers(sessionId: string): Promise<PollResult>;
  send(sessionId: string, text: string, opts?: { json?: unknown; strict?: boolean }): Promise<SendResult>;
  leave(sessionId: string): Promise<LeaveResult>;
  deleteSession(sessionId: string): Promise<DeleteSessionResult>;
  status(sessionId: string): Promise<StatusResult>;
  renew(sessionId: string, ttl?: number): Promise<RenewResult>;
  /**
   * Disposes this runtime's private resources: waits for in-flight CLI child
   * processes to settle, then removes only this runtime's own jq wrapper
   * directory (never another runtime's). Safe to call repeatedly; a later CLI
   * invocation lazily creates a fresh wrapper.
   */
  dispose(): Promise<void>;
}

// Known server error identifiers (JSON `error` field) → RuntimeError code.
// Single extension point: add a new identifier here (and a spec scenario) to
// make it drive recovery. Unknown identifiers fall through to the heuristics.
const SERVER_ERROR_CODES: Record<string, RuntimeErrorCode> = {
  agent_not_in_session: "agent-not-in-session",
  session_not_found: "session-expired",
  missing_session_key: "authentication",
  persistence_unavailable: "persistence-unavailable",
  server_binding_mismatch: "server-binding-mismatch",
  verification_mode_mismatch: "verification-mode-mismatch",
  identity_limit_reached: "capacity",
  claim_receipt_limit_reached: "capacity",
};

export function classifyError(
  stderr: string,
  stdout: string,
  sessionId?: string,
  verifiedOnly = false,
  proofs: readonly string[] = [],
  command?: string
): RuntimeError {
  const combined = redactCredentials(`${stderr} ${stdout}`, proofs) as string;

  // Structured-first: stdout is JSON-only by nexus.sh contract. A known
  // `error` identifier is authoritative and maps deterministically.
  try {
    const parsed = JSON.parse(stdout.trim());
    if (parsed && typeof parsed.error === "string") {
      const code = (verifiedOnly || command === "renew" || command === "delete-session") && parsed.error === "invalid_session_key" ? "authentication"
        : verifiedOnly && parsed.error === "session_not_found" ? "session-unavailable"
        : SERVER_ERROR_CODES[parsed.error];
      if (code) {
        const message = command === "renew" && code === "authentication"
          ? `${combined}\nRestore the saved credential directory from a persistent volume or backup; rejoining an active ID cannot recover its key.`
          : combined;
        return new RuntimeError(code, message, { sessionId, cliOutput: stdout, proofs });
      }
    }
  } catch {
    // Not JSON (transport failure, partial output) → fall through to heuristics.
  }

  const lower = combined.toLowerCase();

  if (
    lower.includes("agent") &&
    (lower.includes("not in session") ||
      lower.includes("not_in_session") ||
      lower.includes("not found"))
  ) {
    return new RuntimeError("agent-not-in-session", combined, {
      sessionId,
      cliOutput: stdout,
      proofs,
    });
  }

  if (
    lower.includes("expired") ||
    lower.includes("session not found") ||
    lower.includes("session_not_found") ||
    (lower.includes("404") && !lower.includes("command not found"))
  ) {
    return new RuntimeError(verifiedOnly ? "session-unavailable" : "session-expired", combined, {
      sessionId,
      cliOutput: stdout,
      proofs,
    });
  }

  if (
    lower.includes("connection refused") ||
    lower.includes("econnrefused") ||
    lower.includes("enetunreach") ||
    lower.includes("exit code 6") ||
    lower.includes("exit code 7")
  ) {
    return new RuntimeError("network", combined, {
      sessionId,
      cliOutput: stdout,
      proofs,
    });
  }

  return new RuntimeError("cli-error", combined, {
    sessionId,
    cliOutput: stdout,
    proofs,
  });
}

/**
 * Reconstruct nexus.sh local session state on disk.
 * nexus.sh expects ~/.config/messaging/sessions/<sid>/agent to contain
 * the agent-id. Without it, poll/send fail with "missing --agent-id".
 *
 * This is needed when join() returns agent_id_taken (idempotent rejoin)
 * because the normal nexus.sh join path (which writes these files) is
 * skipped.
 */
function ensureLocalSessionState(sessionId: string, agentName: string): void {
  const home = homedir();
  const sessionDir = resolve(home, ".config", "messaging", "sessions", sessionId);
  const agentFile = resolve(sessionDir, "agent");

  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(agentFile, agentName, "utf-8");
    const keyFile = resolve(sessionDir, "key");
    if (!existsSync(keyFile) || !readFileSync(keyFile, "utf8").trim()) {
      console.warn(`[nexus-messaging] Session ${sessionId} recovered without a key; authenticated renewal is unavailable. Restore and persist ~/.config/messaging from a volume or backup.`);
    }
  } catch {
    // best-effort — if this fails, poll will still get --agent-id from config
  }
}

// POSIX single-quote escaping: a bundled-jq path containing quotes,
// whitespace, or other shell-significant characters is exec'd as exactly one
// argument with no injected shell syntax.
function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function createRuntime(config: NexusMessagingConfig): Runtime {
  if (!existsSync(config.cliPath)) {
    throw new Error(
      `[nexus-messaging] CLI not found at config.cliPath: ${config.cliPath}`
    );
  }

  const timeoutMs: number = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // Resolve bundled jq binary based on architecture.
  // The plugin ships jq-linux-x64 and jq-linux-arm64 in bin/; other platforms
  // (e.g. macOS) use the system jq. Instead of creating a symlink (fails on read-only mounts), we create
  // a wrapper script at runtime that calls the arch-specific binary.
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const pluginBinDir = resolve(pluginDir, "bin");
  const jqArch = arch() === "arm64" ? "arm64" : "x64";
  const jqBundled = resolve(pluginBinDir, `jq-linux-${jqArch}`);

  // Private per-runtime wrapper directory under the OS temp dir: mkdtemp makes
  // the path unpredictable and fresh for every wrapper creation, so no other
  // runtime instance — a CLI process resolving an ephemeral capture of this
  // plugin, or a second runtime created in this same process (a plugin reload)
  // — can write to this runtime's wrapper, and stale or recursive wrappers from
  // older plugin versions cannot pre-exist inside it.
  // /tmp is always writable, even when the plugin dir is mounted read-only.
  // The wrapper is created LAZILY on the first CLI invocation: a process that
  // loads the plugin without issuing CLI children (an `openclaw nexus-messaging`
  // CLI registration that only reads persisted health) never allocates a
  // wrapper directory, and a stopped-then-restarted service gets a fresh
  // wrapper after disposal instead of inheriting a deleted PATH entry.
  const useBundledJq = platform() === "linux" && existsSync(jqBundled);
  let jqWrapperDir = "";
  let cachedEnv: NodeJS.ProcessEnv | null = null;

  function createWrapperDir(): string {
    let dir = "";
    try {
      dir = mkdtempSync(join(tmpdir(), "nexus-messaging-bin-"));
      // Deterministic content; the exec target is shell-quoted so a plugin
      // directory path containing quote/whitespace characters cannot inject
      // shell syntax and still resolves to the right binary.
      writeFileSync(join(dir, "jq"), `#!/bin/sh\nexec ${shellQuotePosix(jqBundled)} "$@"\n`, { mode: 0o755 });
      return dir;
    } catch {
      // Clean up this runtime's own half-written directory — never another
      // runtime's — and fall back to the system jq.
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
      return "";
    }
  }

  function cliEnv(): NodeJS.ProcessEnv {
    if (cachedEnv) return cachedEnv;
    // Only set when the wrapper was written (which requires useBundledJq), so a
    // stale wrapper from another runtime can never shadow the system jq.
    let extraPath = "";
    if (useBundledJq) {
      jqWrapperDir = createWrapperDir();
      extraPath = jqWrapperDir;
    }
    cachedEnv = {
      ...process.env,
      NEXUS_URL: config.url,
      ...(extraPath ? { PATH: `${extraPath}:${process.env.PATH ?? ""}` } : {}),
    };
    return cachedEnv;
  }

  // In-flight CLI child processes of THIS runtime: disposal waits for them to
  // settle before removing the wrapper directory, so a running `nexus.sh`
  // child never loses its PATH entry mid-execution.
  const inFlightChildren = new Set<Promise<unknown>>();

  async function dispose(): Promise<void> {
    while (inFlightChildren.size > 0) {
      await Promise.allSettled([...inFlightChildren]);
    }
    const dir = jqWrapperDir;
    jqWrapperDir = "";
    cachedEnv = null;
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort — OS temp reaping applies
      }
    }
  }

  const knownStrict = new Set<string>();
  const knownProofs = new Set<string>();
  const rememberProof = (value: unknown) => { if (typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)) knownProofs.add(value); };
  const normalize = (value: string) => { try { const u = new URL(value); return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`; } catch { return value.replace(/\/+$/, ""); } };
  function strictBinding(sessionId: string): { strict: boolean; server?: string } {
    if (!/^[a-f0-9]{48}$/i.test(sessionId)) return { strict: knownStrict.has(sessionId) };
    const root = resolve(homedir(), ".config", "messaging");
    const active = resolve(root, "sessions", sessionId);
    const policy = resolve(active, "policy");
    if (existsSync(policy) && readFileSync(policy, "utf8").trim() === "verifiedOnly") {
      knownStrict.add(sessionId);
      const proof = resolve(active, "key");
      if (existsSync(proof)) rememberProof(readFileSync(proof, "utf8").trim());
      const server = resolve(active, "server");
      return { strict: true, server: existsSync(server) ? normalize(readFileSync(server, "utf8").trim()) : undefined };
    }
    const identities = resolve(root, "identities"), servers = new Set<string>();
    if (existsSync(identities)) for (const hash of readdirSync(identities)) {
      const file = resolve(identities, hash, sessionId, `${config.agentName}.json`);
      if (!existsSync(file)) continue;
      const record = JSON.parse(readFileSync(file, "utf8"));
      rememberProof(record.sessionKey);
      if (record.v === 1 && record.verifiedOnly === true && record.sessionId === sessionId && record.agentId === config.agentName && typeof record.serverUrl === "string") servers.add(normalize(record.serverUrl));
    }
    // Anonymous creates have policy evidence without a member credential.
    // Follow it before passing the plugin's ambient URL as an explicit CLI flag.
    const policies = resolve(root, "policies");
    if (!servers.size && existsSync(policies)) for (const hash of readdirSync(policies)) {
      if (!/^[a-f0-9]{64}$/.test(hash)) continue;
      const file = resolve(policies, hash, `${sessionId}.json`);
      if (!existsSync(file)) continue;
      try {
        const record = JSON.parse(readFileSync(file, "utf8"));
        if (record.v !== 1 || record.verifiedOnly !== true || record.sessionId !== sessionId
          || typeof record.serverUrl !== "string" || normalize(record.serverUrl) !== record.serverUrl
          || createHash("sha256").update(record.serverUrl).digest("hex") !== hash) throw new Error("Invalid policy");
        servers.add(record.serverUrl);
      } catch { throw new RuntimeError("cli-error", "Could not read the saved strict policy; retain local state and check storage", { sessionId }); }
    }
    if (servers.size > 1) throw new RuntimeError("server-binding-mismatch", "Multiple retained servers match; select the original binding explicitly", { sessionId });
    if (servers.size) knownStrict.add(sessionId);
    return { strict: knownStrict.has(sessionId), server: [...servers][0] };
  }
  const isVerified = (sessionId: string) => strictBinding(sessionId).strict;

  // The plugin's poll passes no --agent-id, so nexus.sh resolves the identity
  // itself: a non-strict poll reads the locally persisted active identity
  // (~/.config/messaging/sessions/<sid>/agent); a strict poll uses the single
  // identity record selected for the bound server (preferring the locally
  // active agent when the policy file exists). The checkpoint binding must
  // carry that same identity — config.agentName alone is not the binding, and
  // the identity is never treated as authorization (strict mismatch rules and
  // proof checks stay in strictBinding/execCli).
  function readTrimmed(file: string): string | null {
    try {
      if (!existsSync(file)) return null;
      const value = readFileSync(file, "utf8").trim();
      return value === "" ? null : value;
    } catch {
      return null;
    }
  }

  function readActiveStrictState(sessionId: string): { activeAgent: string | null; activeServer: string | null; activePolicy: boolean } {
    const activeDir = resolve(homedir(), ".config", "messaging", "sessions", sessionId);
    let activePolicy = false;
    try {
      const policyFile = resolve(activeDir, "policy");
      activePolicy = existsSync(policyFile) && readFileSync(policyFile, "utf8").trim() === "verifiedOnly";
    } catch {
      activePolicy = false;
    }
    const activeAgent = readTrimmed(resolve(activeDir, "agent"));
    const rawServer = readTrimmed(resolve(activeDir, "server"));
    return { activeAgent, activeServer: rawServer === null ? null : normalize(rawServer), activePolicy };
  }

  function readIdentityRecords(sessionId: string): Array<{ agentId: string; serverUrl: string }> {
    const root = resolve(homedir(), ".config", "messaging");
    const identities = resolve(root, "identities");
    const records: Array<{ agentId: string; serverUrl: string }> = [];
    if (!existsSync(identities) || !/^[a-f0-9]{48}$/i.test(sessionId)) return records;
    for (const hash of readdirSync(identities)) {
      const dir = resolve(identities, hash, sessionId);
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        const agentId = file.slice(0, -5);
        if (!/^[a-zA-Z0-9._-]{1,128}$/.test(agentId) || agentId === "." || agentId === "..") continue;
        let record: any;
        try {
          record = JSON.parse(readFileSync(resolve(dir, file), "utf8"));
        } catch {
          continue;
        }
        if (record?.v === 1 && record.verifiedOnly === true && record.sessionId === sessionId
          && typeof record.agentId === "string" && record.agentId === agentId
          && typeof record.serverUrl === "string" && typeof record.sessionKey === "string"
          && /^[a-f0-9]{64}$/.test(record.sessionKey)) {
          records.push({ agentId, serverUrl: normalize(record.serverUrl) });
        }
      }
    }
    return records;
  }

  function hasPolicyRecords(sessionId: string): boolean {
    const root = resolve(homedir(), ".config", "messaging");
    const policies = resolve(root, "policies");
    if (!existsSync(policies) || !/^[a-f0-9]{48}$/i.test(sessionId)) return false;
    for (const hash of readdirSync(policies)) {
      if (!/^[a-f0-9]{64}$/.test(hash)) continue;
      const file = resolve(policies, hash, `${sessionId}.json`);
      if (!existsSync(file)) continue;
      try {
        const record = JSON.parse(readFileSync(file, "utf8"));
        if (record?.v === 1 && record.verifiedOnly === true && record.sessionId === sessionId
          && typeof record.serverUrl === "string" && normalize(record.serverUrl) === record.serverUrl) return true;
      } catch {
        // An unreadable policy record cannot supply routing evidence here; the
        // CLI's own policy scan stays authoritative for actual requests.
      }
    }
    return false;
  }

  // The identity the CLI poll would route as for this session under the given
  // resolved server, or null when the CLI itself could not resolve one (the
  // poll would fail: missing agent-id, ambiguous binding, missing proof).
  function resolvePollAgentId(sessionId: string, server: string): string | null {
    const active = readActiveStrictState(sessionId);
    const records = readIdentityRecords(sessionId);
    const strictEvidence = records.length > 0 || active.activePolicy || hasPolicyRecords(sessionId);
    if (!strictEvidence) {
      // Non-strict: the CLI reads the locally persisted active identity file.
      return active.activeAgent;
    }
    // Strict routing: select identity records for the resolved server,
    // preferring the locally active agent (the CLI seeds its agent filter from
    // the active agent when the policy file exists). The poll requires exactly
    // one selected record; anything else fails on the CLI side too.
    const agentFilter = active.activePolicy ? active.activeAgent : "";
    const selected = records.filter(
      (r) => r.serverUrl === server && (agentFilter === null || agentFilter === "" || r.agentId === agentFilter),
    );
    if (selected.length === 1) return selected[0]!.agentId;
    return null;
  }

  // Effective poll binding for the delivery checkpoint: the same strict
  // routing/identity resolution the CLI call path uses. For strict sessions
  // with a retained server, the retained (normalized) server overrides
  // config.url; a configured session whose configured URL conflicts with that
  // retained server fails exactly like the CLI poll would (fail-closed before
  // any poll is issued). Non-strict sessions bind to the normalized config URL.
  // The identity is the one the CLI poll actually routes as (not
  // config.agentName); when it cannot be resolved, the binding fails closed.
  function resolveEffectiveBinding(sessionId: string): EffectiveBinding {
    const binding = strictBinding(sessionId);
    if (binding.strict && binding.server && config.sessions.some((s) => s.id === sessionId) && normalize(config.url) !== binding.server) {
      throw new RuntimeError("server-binding-mismatch", "Configured destination differs from the original strict server", { sessionId });
    }
    const server = binding.server ?? normalize(config.url);
    const agentId = resolvePollAgentId(sessionId, server);
    if (agentId === null) {
      throw new RuntimeError(
        "cli-error",
        `The effective poll identity for session ${sessionId} cannot be resolved from local state (the CLI poll would fail: no persisted active agent or unambiguous strict identity for server ${server})`,
        { sessionId },
      );
    }
    return { server, agentId };
  }

  async function execCli(
    args: string[],
    sessionId?: string,
    pinnedServer?: string
  ): Promise<string> {
    const binding = sessionId ? strictBinding(sessionId) : { strict: false, server: undefined };
    if (sessionId && !binding.strict && ["renew", "delete-session"].includes(args[0]!) && /^[a-f0-9]{48}$/i.test(sessionId)) {
      const proof = resolve(homedir(), ".config", "messaging", "sessions", sessionId, "key");
      try {
        if (existsSync(proof)) rememberProof(readFileSync(proof, "utf8").trim());
      } catch {
        throw new RuntimeError("authentication",
          `Could not read the saved ${args[0] === "renew" ? "renewal" : "creator"} credential. Check file permissions. Restore the credential directory from a persistent volume or backup if needed.`,
          { sessionId });
      }
    }
    if (binding.strict && binding.server && args[0] !== "delete-session") {
      // Configured strict destination protection applies to every strict
      // call, pinned and unpinned alike: a session configured in this plugin
      // polls only its configured destination, and pinning must never
      // bypass that guard.
      if (config.sessions.some(s => s.id === sessionId) && normalize(config.url) !== binding.server) {
        throw new RuntimeError("server-binding-mismatch", "Configured destination differs from the original strict server", { sessionId });
      }
      if (pinnedServer !== undefined) {
        // A pinned poll must hit exactly the server its checkpoint tuple was
        // resolved for: a strict binding that changed since that resolution
        // fails closed here instead of being silently re-routed to the new
        // server. The CLI's own strict routing and proof requirements stay
        // fully in force for the pinned identity.
        if (binding.server !== normalize(pinnedServer)) {
          throw new RuntimeError(
            "server-binding-mismatch",
            `The strict session binding changed after the delivery checkpoint was resolved (pinned ${normalize(pinnedServer)}, now ${binding.server})`,
            { sessionId },
          );
        }
      } else {
        args = [...args];
        const urlIndex = args.indexOf("--url");
        if (urlIndex >= 0) args[urlIndex + 1] = binding.server;
      }
    }
    try {
      const child = execFileAsync(config.cliPath, args, {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER,
        env: cliEnv(),
      });
      inFlightChildren.add(child);
      let stdout: string;
      try {
        stdout = (await child).stdout ?? "";
      } finally {
        inFlightChildren.delete(child);
      }
      return stdout.trim();
    } catch (err: unknown) {
      const error = err as NodeJS.ErrnoException & {
        stderr?: string;
        stdout?: string;
        killed?: boolean;
      };

      if (error.code === "ENOENT") {
        throw new RuntimeError("cli-not-found", error.message, { sessionId });
      }

      if (error.killed) {
        throw new RuntimeError(
          "timeout",
          `Command timed out after ${timeoutMs}ms`,
          { sessionId }
        );
      }

      throw classifyError(error.stderr ?? "", error.stdout ?? "", sessionId, binding.strict || (sessionId ? isVerified(sessionId) : false), [...knownProofs], args[0]);
    }
  }

  function parseJson<T>(raw: string, sessionId?: string): T {
    try {
      const parsed = JSON.parse(raw);
      rememberProof(parsed?.sessionKey);
      return (sessionId && (isVerified(sessionId) || parsed?.verifiedOnly === true) ? omitCredentialMetadata(parsed) : parsed) as T;
    } catch {
      throw new RuntimeError("parse-failure", `Invalid JSON output: ${raw}`, {
        sessionId,
        cliOutput: raw,
        proofs: [...knownProofs],
      });
    }
  }

  return {
    isVerified,
    resolveEffectiveBinding,
    dispose,
    async join(sessionId: string): Promise<JoinResult> {
      try {
        const raw = await execCli(
          ["join", sessionId, "--agent-id", config.agentName, "--url", config.url],
          sessionId
        );
        const result = parseJson<JoinResult>(raw, sessionId);
        if (result.verifiedOnly) {
          knownStrict.add(sessionId);
          const { sessionKey: _key, ...safe } = result;
          return { ...safe, sessionId };
        }
        return result;
      } catch (err: unknown) {
        // agent_id_taken means we're already in the session — treat as success.
        // The server returns an error HTTP status but this is semantically idempotent.
        if (
          !isVerified(sessionId) &&
          err instanceof RuntimeError &&
          (err.cliOutput ?? err.message).includes("agent_id_taken")
        ) {
          // Reconstruct nexus.sh local state so poll/send can find the agent-id.
          // nexus.sh persists agent-id at ~/.config/messaging/sessions/<sid>/agent
          // which is lost on container recreate (ephemeral filesystem).
          // Reconstruct only after successful default-mode evidence or legacy lookup failure.
          // Fetch current session state to recover expiresAt.
          // Without this, tracker.expiresAt stays null and renewal
          // only fires on the first tick (defensive, but delayed).
          try {
            const raw = await execCli(
              ["status", sessionId, "--url", config.url],
              sessionId
            );
            const st = parseJson<StatusResult & { verifiedOnly?: boolean }>(raw, sessionId);
            if (st.verifiedOnly) { knownStrict.add(sessionId); throw new RuntimeError("authentication", "Strict entry requires original proof", { sessionId }); }
            ensureLocalSessionState(sessionId, config.agentName);
            return { sessionId, sessionKey: "", expiresAt: st.expiresAt };
          } catch (lookupError) {
            if (isVerified(sessionId)) throw lookupError;
            ensureLocalSessionState(sessionId, config.agentName);
            return { sessionId, sessionKey: "" };
          }
        }
        throw err;
      }
    },

    async poll(sessionId: string, after?: string, pin?: EffectiveBinding): Promise<PollResult> {
      // A pinned (automatic delivery) poll launches with exactly the loaded
      // checkpoint tuple's server and identity as explicit CLI flags: the
      // child never re-resolves the effective identity from local state, so
      // state rewritten while the load, the launch, or the child is in flight
      // cannot change which identity/server this poll routes as. Explicit
      // (unpinned) reads keep their existing semantics.
      const args = ["poll", sessionId];
      if (pin !== undefined) {
        args.push("--url", pin.server, "--agent-id", pin.agentId);
      } else {
        args.push("--url", config.url);
      }
      if (after !== undefined) {
        args.push("--after", after);
      }
      const raw = await execCli(args, sessionId, pin?.server);
      return parseJson<PollResult>(raw, sessionId);
    },

    async pollMembers(sessionId: string): Promise<PollResult> {
      const args = ["poll", sessionId, "--url", config.url, "--members"];
      const raw = await execCli(args, sessionId);
      return parseJson<PollResult>(raw, sessionId);
    },

    async send(sessionId: string, text: string, opts?: { json?: unknown; strict?: boolean }): Promise<SendResult> {
      const args = ["send", sessionId, text, "--url", config.url];
      if (opts?.json !== undefined) {
        args.push("--json", JSON.stringify(opts.json));
      }
      if (opts?.strict) {
        args.push("--strict");
      }
      const raw = await execCli(args, sessionId);
      return parseJson<SendResult>(raw, sessionId);
    },

    async leave(sessionId: string): Promise<LeaveResult> {
      const raw = await execCli(
        ["leave", sessionId, "--url", config.url],
        sessionId
      );
      return parseJson<LeaveResult>(raw, sessionId);
    },

    async deleteSession(sessionId: string): Promise<DeleteSessionResult> {
      const raw = await execCli(
        ["delete-session", sessionId, "--yes", "--agent-id", config.agentName, "--url", config.url],
        sessionId,
      );
      let result: Partial<DeleteSessionResult> | undefined;
      try { result = JSON.parse(raw); } catch { /* A malformed result cannot authorize cleanup. */ }
      if (result?.sessionId !== sessionId || typeof result.deleted !== "boolean" ||
          typeof result.alreadyAbsent !== "boolean" || result.deleted === result.alreadyAbsent ||
          typeof result.localStateCleaned !== "boolean") {
        throw new RuntimeError("parse-failure", "Unconfirmed session deletion result", { sessionId });
      }
      return {
        sessionId, deleted: result.deleted, alreadyAbsent: result.alreadyAbsent, localStateCleaned: result.localStateCleaned,
        ...(typeof result.hint === "string" ? { hint: redactCredentials(result.hint, [...knownProofs]) as string } : {}),
      };
    },

    async status(sessionId: string): Promise<StatusResult> {
      const raw = await execCli(
        ["status", sessionId, "--url", config.url],
        sessionId
      );
      return parseJson<StatusResult>(raw, sessionId);
    },

    async renew(sessionId: string, ttl?: number): Promise<RenewResult> {
      const args = ["renew", sessionId, "--url", config.url];
      if (ttl !== undefined) {
        args.push("--ttl", String(ttl));
      }
      const raw = await execCli(args, sessionId);
      return parseJson<RenewResult>(raw, sessionId);
    },
  };
}

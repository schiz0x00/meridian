/**
 * Domain types shared by the main process, preload and renderer.
 *
 * These types describe persisted records and runtime snapshots. Secret material
 * (passwords, passphrases, private keys, API keys) is never part of a persisted
 * record: records hold opaque secret references, and only the main-process
 * SecretStore can resolve them.
 */

/* -------------------------------------------------------------------------- */
/* Primitives                                                                  */
/* -------------------------------------------------------------------------- */

export type ThemeMode = "system" | "light" | "dark";
export type Density = "comfortable" | "compact";
export type HealthState =
  "nominal" | "strained" | "critical" | "offline" | "connecting" | "error";
export type ServerStatus = "online" | "offline" | "connecting" | "error" | "unknown";
export type Severity = "info" | "warning" | "critical";
export type AuthType = "password" | "key";
export type ContainerRuntime = "docker" | "podman";
export type TerminalType = "ssh" | "mosh";
export type TunnelType = "local" | "remote" | "dynamic";
export type TunnelState = "stopped" | "starting" | "running" | "error";
export type AlertState = "active" | "acknowledged" | "resolved";
export type AlertMetric =
  "cpu" | "memory" | "disk" | "load" | "offline" | "container" | "custom";
export type AlertOperator = "gt" | "gte" | "lt" | "lte" | "eq" | "neq";
export type AiProviderKind = "openai" | "anthropic" | "openai-compatible";
export type IsoTimestamp = string;

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

export interface TerminalSettings {
  fontFamily: string;
  fontSize: number;
  themeId: string;
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  scrollback: number;
  /* T10b (additive optional): user-defined quick keys shown after the
   * built-in ones. Absent on pre-T10b stored settings (treated as none). */
  quickKeys?: CustomQuickKey[];
  /* T10b (additive optional): OSC 9/777 notifications from remote apps.
   * Absent means enabled. */
  oscNotifications?: boolean;
}

/** A user-defined quick key (T10b). `payload` is a key chord (`Ctrl+R`,
 * `Alt+.`, `F5`) or literal text with `\n`/`\t`/`\e`/`\xNN` escapes, unless
 * `literal` is set (pinned snippet commands send verbatim). */
export interface CustomQuickKey {
  id: string;
  label: string;
  payload: string;
  literal?: boolean;
}

/** Per-server terminal session preset (T10b, additive). */
export type TerminalSessionMode = "plain" | "tmux" | "zellij";

export interface MonitoringSettings {
  intervalSeconds: number;
  pauseWhenHidden: boolean;
  historyPoints: number;
}

export interface NotificationSettings {
  alerts: boolean;
  scripts: boolean;
  desktop: boolean;
  /** T10d additive: notify when an alert resolves (default off). */
  alertResolved?: boolean;
  /** T10d additive: notify when a script batch finishes while unfocused (default off). */
  scriptsUnfocused?: boolean;
}

export interface TraySettings {
  showIcon: boolean;
  keepRunningInTray: boolean;
}

/** T10d (M7): one user-defined custom metric for a server. */
export interface CustomMetricDefinition {
  label: string;
  command: string;
  unit: string;
  warnThreshold?: number;
  criticalThreshold?: number;
}

/** T10d (M7): a collected custom-metric value in a sample. */
export interface CustomMetricValue {
  /** Configured label. `label` is the displayed one, which JSON output can override. */
  metric?: string;
  label: string;
  unit: string;
  value: number | null;
  state: "ok" | "warn" | "critical" | "unknown";
  reason?: string;
}

export interface SecuritySettings {
  autoLockMinutes: number;
  lockOnMinimize: boolean;
}

export interface NetworkSettings {
  proxyId: string | null;
}

export interface AssistantSettings {
  defaultProviderId: string | null;
}

export interface Settings {
  theme: ThemeMode;
  density: Density;
  reduceMotion: boolean;
  terminal: TerminalSettings;
  monitoring: MonitoringSettings;
  notifications: NotificationSettings;
  security: SecuritySettings;
  network: NetworkSettings;
  assistant: AssistantSettings;
  /** T10d additive: tray behaviour (absent in older configs = defaults off). */
  tray?: TraySettings;
}

/* -------------------------------------------------------------------------- */
/* Inventory                                                                   */
/* -------------------------------------------------------------------------- */

export interface FailoverTarget {
  host: string;
  port: number;
  jumpServerId?: string;
}

export interface ServerProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  /** Opaque reference into the encrypted secret store. */
  passwordRef?: string;
  keyId?: string;
  /** Opaque reference into the encrypted secret store. */
  keyPassphraseRef?: string;
  groupIds: string[];
  tags: string[];
  notes: string;
  terminalType: TerminalType;
  jumpServerId?: string;
  proxyId?: string;
  failover?: FailoverTarget;
  startupScript?: string;
  /* T10b (additive): terminal session preset chosen per server. */
  terminalSessionMode?: TerminalSessionMode;
  terminalSessionName?: string;
  sftpDefaultDir: string;
  metricsEnabled: boolean;
  containersEnabled: boolean;
  containerRuntime: ContainerRuntime;
  agentForwarding: boolean;
  keepaliveSeconds: number;
  wolMac?: string;
  /** Wake-on-LAN (T7b, additive): directed broadcast override (default 255.255.255.255). */
  wolBroadcast?: string;
  defaultInterface?: string;
  hiddenDisks: string[];
  /** T10d (M7, additive): user-defined custom metrics (max 8). */
  customMetrics?: CustomMetricDefinition[];
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/** Server record safe to send to the renderer. */
export interface ServerSnapshot {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  keyId?: string;
  groupIds: string[];
  tags: string[];
  notes: string;
  terminalType: TerminalType;
  jumpServerId?: string;
  proxyId?: string;
  failover?: FailoverTarget;
  startupScript?: string;
  /* T10b (additive): terminal session preset chosen per server. */
  terminalSessionMode?: TerminalSessionMode;
  terminalSessionName?: string;
  sftpDefaultDir: string;
  metricsEnabled: boolean;
  containersEnabled: boolean;
  containerRuntime: ContainerRuntime;
  agentForwarding: boolean;
  keepaliveSeconds: number;
  wolMac?: string;
  /** Wake-on-LAN (T7b, additive): directed broadcast override (default 255.255.255.255). */
  wolBroadcast?: string;
  defaultInterface?: string;
  hiddenDisks: string[];
  /** T10d (M7, additive). */
  customMetrics?: CustomMetricDefinition[];
  hasPassword: boolean;
  hasKey: boolean;
  hasKeyPassphrase: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface Group {
  id: string;
  name: string;
  color: string;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface KeyMeta {
  id: string;
  name: string;
  algorithm: string;
  publicKey: string;
  fingerprint: string;
  comment: string;
  hasPassphrase: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface KeyInstallResult {
  installed: boolean;
  alreadyPresent: boolean;
  path: string;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  description: string;
  tags: string[];
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface ContainerTemplate {
  id: string;
  name: string;
  image: string;
  command: string;
  ports: string[];
  env: string[];
  mounts: string[];
  labels: string[];
  serverIds: string[];
  /** Containers (T6a, additive optional). */
  restartPolicy?: "no" | "always" | "unless-stopped" | "on-failure";
  network?: string;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface Tunnel {
  id: string;
  name: string;
  serverId: string;
  type: TunnelType;
  bindHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  autoStart: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface TunnelRuntime {
  tunnelId: string;
  state: TunnelState;
  bytesIn: number;
  bytesOut: number;
  connections: number;
  error?: string;
}

export interface AlertRule {
  id: string;
  name: string;
  metric: AlertMetric;
  operator: AlertOperator;
  threshold: number;
  durationSeconds: number;
  scope: "all" | "server" | "group";
  scopeId?: string;
  severity: Severity;
  cooldownSeconds: number;
  enabled: boolean;
  /** T10d (M6b, additive): container name for `container` metric rules. */
  containerName?: string;
  /** Configured custom metric label for `custom` metric rules. */
  customMetricLabel?: string;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface AlertEvent {
  id: string;
  ruleId: string;
  serverId: string;
  severity: Severity;
  state: AlertState;
  message: string;
  value: number;
  startedAt: IsoTimestamp;
  resolvedAt?: IsoTimestamp;
  acknowledgedAt?: IsoTimestamp;
}

export interface ProxyProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  authType: AuthType;
  username: string;
  /** Opaque reference into the encrypted secret store. */
  passwordRef?: string;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/** Proxy record safe to send to the renderer (T10e): no secret or secret ref. */
export interface ProxySnapshot {
  id: string;
  name: string;
  host: string;
  port: number;
  authType: AuthType;
  username: string;
  hasPassword: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/** One stage of a staged proxy test (T10e). */
export interface ProxyTestStage {
  id: "tcp" | "greeting" | "connect";
  label: string;
  status: "ok" | "failed" | "skipped";
  durationMs?: number;
  message?: string;
}

/** Result of `proxies.test` (T10e): stage-by-stage SOCKS5 probe. */
export interface ProxyTestResult {
  ok: boolean;
  reachable: boolean;
  authenticated: boolean;
  connected: boolean;
  latencyMs: number;
  target: { host: string; port: number };
  proxy: { host: string; port: number };
  stages: ProxyTestStage[];
  error?: { code: string; message: string };
}

export interface HostKeyInfo {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  publicKey: string;
}

export interface ServerTestResult {
  reachable: boolean;
  authenticated: boolean;
  latencyMs: number;
  hostKey: HostKeyInfo | null;
  hostKeyTrusted: boolean;
  hostname?: string;
  os?: string;
  kernel?: string;
  error?: { code: string; message: string };
}

export interface KnownHost {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  addedAt: IsoTimestamp;
}

export interface KnownHostSnapshot {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  addedAt: IsoTimestamp;
}

export interface ScriptRun {
  id: string;
  snippetId?: string;
  serverId: string;
  command: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  exitCode: number | null;
  startedAt: IsoTimestamp;
  finishedAt?: IsoTimestamp;
  output: string;
  /* Scripts (T7a, additive optional fields). */
  /** Owning batch id for runs created by the batch runner. */
  batchId?: string;
  /** Wall-clock duration once the run reached a terminal state. */
  durationMs?: number;
  /** Total bytes produced (before any capping), when known. */
  outputBytes?: number;
  /** True when the retained/stored output was capped (see service). */
  truncated?: boolean;
  /** Connection/auth/timeout failure detail (absent for plain non-zero exits). */
  error?: { code: string; message: string };
}

/* -------------------------------------------------------------------------- */
/* Scripts (T7a)                                                               */
/* -------------------------------------------------------------------------- */

export type ScriptRunStatus =
  "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type ScriptBatchStatus = "running" | "completed" | "cancelled";

/**
 * One server's run inside a batch, without retained output (use
 * `scripts.output(runId)` for that). This is `ScriptRun` minus `output`
 * plus batch bookkeeping; `status` additionally allows `"queued"`.
 */
export interface ScriptRunSummary {
  id: string;
  batchId: string;
  snippetId?: string;
  serverId: string;
  command: string;
  status: ScriptRunStatus;
  exitCode: number | null;
  startedAt: IsoTimestamp;
  finishedAt?: IsoTimestamp;
  durationMs?: number;
  /** Total bytes produced by the run (before capping). */
  outputBytes: number;
  /** True when retained output was capped (head/tail kept with a marker). */
  truncated: boolean;
  error?: { code: string; message: string };
}

export interface ScriptBatch {
  id: string;
  snippetId?: string;
  /** Snippet name, or `"Ad-hoc command"`. */
  name: string;
  command: string;
  serverIds: string[];
  status: ScriptBatchStatus;
  startedAt: IsoTimestamp;
  finishedAt?: IsoTimestamp;
  /** One summary per server, in `serverIds` order. */
  runs: ScriptRunSummary[];
}

/** Input for `scripts.run` (validated by zod at the IPC boundary).
 * T10d (M5): when `command` is given, `snippetId` may also be passed purely
 * as the label/link for history (the snippet must exist); `command` stays
 * the text that is executed. */
export interface ScriptRunInput {
  command?: string;
  snippetId?: string;
  serverIds: string[];
  groupIds?: string[];
  concurrency?: number;
  timeoutSeconds?: number;
}

export interface ScriptOutputResult {
  output: string;
  truncated: boolean;
}

/* -------------------------------------------------------------------------- */
/* AI assistant                                                                */
/* -------------------------------------------------------------------------- */

export type AiReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
/** Wire format of a provider kind (Assistant T8a, additive). */
export type AiProviderFormat = "anthropic" | "openai";

export interface AiProvider {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  model: string;
  /** Opaque reference into the encrypted secret store. */
  apiKeyRef?: string;
  enabled: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  /* Assistant (T8a, additive optional fields). */
  /** User-set output-token cap; undefined means the format/model default. */
  maxOutputTokens?: number;
  /** Anthropic-format `anthropic-version` header value. */
  apiVersion?: string;
  /** Extra header name → opaque secret-store reference (values are secrets). */
  extraHeaderRefs?: Record<string, string>;
  reasoningEffort?: AiReasoningEffort;
  /** Allow plain http:// to private-network hosts (never public hosts). */
  allowInsecure?: boolean;
}

export interface AiProviderSnapshot {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  model: string;
  enabled: boolean;
  hasApiKey: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  /* Assistant (T8a, additive optional fields). Secrets are never included:
   * extra headers are exposed by name only. */
  maxOutputTokens?: number;
  apiVersion?: string;
  reasoningEffort?: AiReasoningEffort;
  allowInsecure?: boolean;
  extraHeaderNames?: string[];
}

export type AiRole = "system" | "user" | "assistant" | "tool";

export interface AiMessage {
  id: string;
  role: AiRole;
  content: string;
  createdAt: IsoTimestamp;
  /* Assistant skills (T11a, additive optional): skill name when the user
   * message was produced by invoking `/name`. */
  skillName?: string;
}

/** A reusable assistant prompt invoked as `/name` (T11a). */
export interface AssistantSkill {
  id: string;
  name: string;
  description: string;
  prompt: string;
  planMode?: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/* Assistant (T8a, additive transcript / view types) ------------------------ */

export type AssistantTurnStatus =
  "running" | "done" | "stopped" | "error" | "refused" | "truncated";

export type AssistantToolStatus =
  "awaiting-approval" | "running" | "done" | "error" | "denied";

export interface AssistantUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** One visible transcript entry. Tool entries carry the call record fields. */
export interface AssistantTranscriptEntry {
  id: string;
  kind: "user" | "assistant" | "tool" | "error";
  /* Assistant skills (T11a, additive optional): skill name for user entries
   * produced by invoking `/name`. */
  skillName?: string;
  text?: string;
  thinking?: string;
  /** Assistant entries partially streamed when the turn was stopped. */
  stopped?: boolean;
  truncated?: boolean;
  /* Tool-call fields (kind === "tool"). */
  requestId?: string;
  callId?: string;
  toolName?: string;
  serverId?: string;
  serverName?: string;
  /** Human-readable command / path / arguments summary. */
  display?: string;
  command?: string;
  path?: string;
  reason?: string;
  input?: unknown;
  status?: AssistantToolStatus;
  resultPreview?: string;
  error?: string;
  createdAt: IsoTimestamp;
}

export interface AiConversation {
  id: string;
  title: string;
  providerId: string;
  messages: AiMessage[];
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  /* Assistant (T8a, additive optional fields). `messages` is kept as the
   * legacy text mirror; `transcript` is the rich visible record and
   * `apiMessages` is the provider-format message list (main-process only,
   * never sent to the renderer). */
  serverIds?: string[];
  planMode?: boolean;
  format?: AiProviderFormat;
  toolsUnavailable?: boolean;
  readOnly?: boolean;
  notice?: string;
  lastTurnStatus?: AssistantTurnStatus;
  transcript?: AssistantTranscriptEntry[];
  apiMessages?: unknown[];
}

export interface AssistantConversationSummary {
  id: string;
  title: string;
  providerId: string;
  serverIds: string[];
  planMode: boolean;
  toolsUnavailable: boolean;
  readOnly: boolean;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/** Renderer-safe conversation view: visible transcript, never the API list. */
export interface AssistantConversationView {
  id: string;
  title: string;
  providerId: string;
  serverIds: string[];
  planMode: boolean;
  toolsUnavailable: boolean;
  readOnly: boolean;
  notice?: string;
  lastTurnStatus?: AssistantTurnStatus;
  transcript: AssistantTranscriptEntry[];
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/** Tool call record carried by `assistant:tool` events. */
export interface AssistantToolCall {
  requestId: string;
  callId: string;
  toolName: string;
  serverId?: string;
  serverName?: string;
  /** Raw model-supplied input object (may be invalid; see `error`). */
  input: unknown;
  /** Exact server name, command or path for approval prompts. */
  display: string;
  command?: string;
  path?: string;
  reason?: string;
  status: AssistantToolStatus;
  resultPreview?: string;
  error?: string;
}

export interface AiProviderTestResult {
  ok: boolean;
  model: string;
  latencyMs: number;
  message?: string;
}

/* -------------------------------------------------------------------------- */
/* Metrics                                                                     */
/* -------------------------------------------------------------------------- */

export interface CpuBreakdown {
  user: number;
  system: number;
  iowait: number;
  nice: number;
  irq: number;
  softirq: number;
  steal: number;
  idle: number;
}

export interface CpuStats {
  usagePercent: number;
  coreCount: number;
  model: string;
  temperatureC?: number;
  breakdown: CpuBreakdown;
  cores: number[];
}

export interface LoadAverage {
  one: number;
  five: number;
  fifteen: number;
}

export interface MemoryStats {
  total: number;
  used: number;
  free: number;
  available: number;
  buffers: number;
  cached: number;
  swapTotal: number;
  swapUsed: number;
}

export interface DiskStats {
  device: string;
  mount: string;
  filesystem: string;
  total: number;
  used: number;
  free: number;
  usagePercent: number;
  readBytesPerSecond: number;
  writeBytesPerSecond: number;
  readIops: number;
  writeIops: number;
  ioWaitPercent: number;
}

export interface NetworkInterfaceStats {
  name: string;
  addresses: string[];
  up: boolean;
  rxBytes: number;
  txBytes: number;
  rxBytesPerSecond: number;
  txBytesPerSecond: number;
  rxPackets: number;
  txPackets: number;
  rxErrors: number;
  txErrors: number;
}

export interface NetworkStats {
  defaultInterface: string | null;
  interfaces: NetworkInterfaceStats[];
}

export interface ProtocolCounters {
  tcp: {
    established: number;
    timeWait: number;
    retransmits: number;
    retransmitPercent: number;
  };
  udp: { inDatagrams: number; outDatagrams: number };
  ip: { inReceives: number; outRequests: number };
  icmp: { inMsgs: number; outMsgs: number };
}

export interface GpuProcess {
  pid: number;
  name: string;
  memoryUsed: number;
}

export interface GpuInfo {
  index: number;
  name: string;
  utilizationPercent: number;
  memoryTotal: number;
  memoryUsed: number;
  temperatureC?: number;
  processes: GpuProcess[];
}

export interface ProcessInfo {
  pid: number;
  user: string;
  cpuPercent: number;
  memoryPercent: number;
  memoryBytes: number;
  state: string;
  command: string;
  threads: number;
  startedAt: IsoTimestamp;
}

/* -------------------------------------------------------------------------- */
/* Process signals                                                             */
/* -------------------------------------------------------------------------- */

export type ProcessSignal = "TERM" | "KILL" | "HUP" | "INT" | "STOP" | "CONT";

export interface MetricSample {
  hostname: string;
  os: string;
  kernel: string;
  arch: string;
  uptimeSeconds: number;
  cpu: CpuStats;
  load: LoadAverage;
  memory: MemoryStats;
  disks: DiskStats[];
  network: NetworkStats;
  protocols: ProtocolCounters;
  gpus: GpuInfo[];
  processes: ProcessInfo[];
  /** T10d (M7, additive): collected custom-metric values. */
  custom?: CustomMetricValue[];
  timestamp: IsoTimestamp;
  source: "builtin" | "custom";
}

export interface HealthAssessment {
  state: HealthState;
  score: number;
  reasons: string[];
}

export interface MetricHistoryPoint {
  /** Epoch milliseconds. */
  t: number;
  /** CPU usage percent (0–100). */
  cpu: number;
  /** Memory used percent (0–100). */
  memory: number;
  /** Highest used percent across disks (0–100). */
  disk: number;
  load1: number;
  /** Bytes/s, summed over all non-loopback interfaces. */
  netRx: number;
  /** Bytes/s, summed over all non-loopback interfaces. */
  netTx: number;
  /** Bytes/s, summed over reported disks. */
  diskRead: number;
  /** Bytes/s, summed over reported disks. */
  diskWrite: number;
}

/* Interactive sign-in prompts (T12b) --------------------------------------- */

/** One server prompt shown in the sign-in dialog. Untrusted plain text. */
export interface AuthPromptPrompt {
  text: string;
  echo: boolean;
}

/** A keyboard-interactive prompt request sent to the renderer (no secrets). */
export interface AuthPromptRequest {
  requestId: string;
  serverId: string;
  serverName: string;
  username: string;
  host: string;
  name?: string;
  instructions?: string;
  prompts: AuthPromptPrompt[];
  /** Time the user has to answer once shown (ms). */
  timeoutMs: number;
  /** Epoch ms deadline once shown. */
  expiresAt: number;
}

export interface ServerRuntimeSnapshot {
  serverId: string;
  status: ServerStatus;
  health: HealthAssessment;
  latencyMs: number | null;
  lastSample: MetricSample | null;
  /** T12b (additive): last background failure needs an interactive sign-in. */
  needsSignIn?: boolean;
  /** T10d (M6b, additive): latest containers overview when fetched for
   * container alert rules; absent means "unknown" for those rules. */
  containers?: DockerContainer[];
  lastError?: { code: string; message: string };
  updatedAt: IsoTimestamp;
}

export interface ServerRuntimeState {
  serverId: string;
  status: ServerStatus;
  lastError?: string;
  latencyMs: number | null;
  lastSample: MetricSample | null;
  history: MetricSample[];
  containers: DockerContainer[];
  activeAlerts: AlertEvent[];
}

/* -------------------------------------------------------------------------- */
/* Terminal                                                                    */
/* -------------------------------------------------------------------------- */

export interface TerminalSession {
  id: string;
  serverId: string;
  title: string;
  cols: number;
  rows: number;
  status: "connecting" | "open" | "closed" | "error";
  error?: string;
  createdAt: IsoTimestamp;
  /* T10b (additive): exit detail, present on ended-session records so a
   * session that ended while locked can show its exit state on re-attach. */
  exitReason?: "closed" | "disconnected" | "error";
  exitCode?: number;
}

/** Result of `terminal.attach` (T10b): bounded replay + stream offsets.
 * `replay` covers stream bytes [replayStartSeq, replayEndSeq); live data
 * continues at replayEndSeq. */
export interface TerminalAttachResult {
  session: TerminalSession;
  replay: Uint8Array;
  replayStartSeq: number;
  replayEndSeq: number;
}

export interface QuickKey {
  id: string;
  label: string;
  sequence: string;
  group: "common" | "navigation" | "control" | "function";
  description: string;
}

/* -------------------------------------------------------------------------- */
/* Docker                                                                      */
/* -------------------------------------------------------------------------- */

export interface DockerPort {
  privatePort: number;
  publicPort?: number;
  /** Bind address on the host (`0.0.0.0`, `127.0.0.1`, `::`, …) when known. */
  hostIp?: string;
  type: "tcp" | "udp";
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  state: "running" | "exited" | "paused" | "created" | "restarting" | "dead";
  status: string;
  ports: DockerPort[];
  createdAt: IsoTimestamp;
  cpuPercent?: number;
  memoryUsed?: number;
  memoryLimit?: number;
}

export interface DockerImage {
  id: string;
  repository: string;
  tag: string;
  size: number;
  createdAt: IsoTimestamp;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  size?: number;
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
}

export interface DockerSystemInfo {
  runtime: ContainerRuntime;
  version: string;
  containers: number;
  containersRunning: number;
  images: number;
  volumes: number;
  networks: number;
  diskUsed: number;
  diskTotal: number;
  /** False when the runtime reports no disk total (diskTotal then mirrors
   *  diskUsed for compatibility). */
  diskTotalKnown?: boolean;
}

export interface ComposeProject {
  name: string;
  status: string;
  configFiles: string[];
}

/* -------------------------------------------------------------------------- */
/* Containers (T6a)                                                            */
/* -------------------------------------------------------------------------- */

export type ContainerAction =
  "start" | "stop" | "restart" | "pause" | "unpause" | "kill" | "remove";

export type ContainerUnavailableReason =
  "disabled" | "not-installed" | "permission-denied" | "daemon-unavailable";

export interface ContainerOverview {
  runtime: ContainerRuntime;
  available: boolean;
  /** Set when available is false. */
  unavailableReason?: ContainerUnavailableReason;
  message?: string;
  version?: string;
  containers: DockerContainer[];
}

export interface ContainerStats {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsed: number;
  memoryLimit: number;
  memoryPercent: number;
  netRx: number;
  netTx: number;
  blockRead: number;
  blockWrite: number;
  pids: number;
}

export interface ContainerLogs {
  text: string;
  truncated: boolean;
}

export interface ContainerRunSpec {
  name?: string;
  image: string;
  command?: string;
  ports: string[];
  env: string[];
  mounts: string[];
  labels: string[];
  restartPolicy?: "no" | "always" | "unless-stopped" | "on-failure";
  network?: string;
}

export interface TemplateDeployResult {
  serverId: string;
  ok: boolean;
  containerId?: string;
  /** Name the deployed container was given (or its generated name read
   *  back from the runtime). */
  containerName?: string;
  error?: { code: string; message: string };
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                 */
/* -------------------------------------------------------------------------- */

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface AssistantState {
  providers: AiProvider[];
  conversations: AiConversation[];
  /* Assistant skills (T11a, additive optional): absent in older stored
   * data (treated as none). */
  skills?: AssistantSkill[];
}

export interface PersistedState {
  version: number;
  servers: ServerProfile[];
  groups: Group[];
  keys: KeyMeta[];
  snippets: Snippet[];
  containerTemplates: ContainerTemplate[];
  tunnels: Tunnel[];
  alertRules: AlertRule[];
  alerts: AlertEvent[];
  proxyProfiles: ProxyProfile[];
  knownHosts: Record<string, KnownHost>;
  settings: Settings;
  scriptRuns: ScriptRun[];
  /** Scripts (T7a): finished/running batch history (newest first). */
  scriptBatches?: ScriptBatch[];
  /** Files extras (T10c): per-server bookmarks and recent entries. */
  sftpBookmarks?: SftpBookmark[];
  sftpRecents?: SftpRecentEntry[];
  assistant: AssistantState;
  window: WindowState;
}

/* -------------------------------------------------------------------------- */
/* Bootstrap snapshot                                                          */
/* -------------------------------------------------------------------------- */

export interface MonitoringState {
  active: boolean;
  paused: boolean;
  intervalSeconds: number;
  serversMonitored: number;
}

export type ToastKind = "info" | "success" | "warning" | "error";

export interface ToastPayload {
  kind: ToastKind;
  title: string;
  message?: string;
  durationMs?: number;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  id: string;
  timestamp: IsoTimestamp;
  level: LogLevel;
  message: string;
  context?: Record<string, unknown>;
}

export interface BootstrapSnapshot {
  version: string;
  platform: NodeJS.Platform;
  isTestMode: boolean;
  servers: ServerSnapshot[];
  groups: Group[];
  keys: KeyMeta[];
  settings: Settings;
  alertRules: AlertRule[];
  tunnels: Tunnel[];
  snippets: Snippet[];
  knownHosts: KnownHostSnapshot[];
  assistant: {
    providers: AiProviderSnapshot[];
    conversationCount: number;
  };
  window: {
    maximized: boolean;
  };
  monitoring: MonitoringState;
  secrets: SecretsStatus;
  /** T8c (additive): present on the redacted bootstrap returned while locked. */
  appLocked?: boolean;
  /** T8c (additive): lock status when the normal snapshot is redacted. */
  lock?: LockStatus;
  /** T10e (additive): redacted proxy profiles (absent on redacted snapshot). */
  proxyProfiles?: ProxySnapshot[];
}

/* -------------------------------------------------------------------------- */
/* App lock (T8c)                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Public lock status. Never carries passcode material. `retryAfterMs` is the
 * remaining unlock-attempt lockout (0 when an attempt is allowed now).
 */
export interface LockStatus {
  enabled: boolean;
  locked: boolean;
  retryAfterMs: number;
  autoLockMinutes: number;
  lockOnMinimize: boolean;
}

/** Result of an unlock attempt; never reveals more than ok / retry delay. */
export interface LockUnlockResult {
  ok: boolean;
  retryAfterMs?: number;
}

/* -------------------------------------------------------------------------- */
/* Audit log (T8c)                                                             */
/* -------------------------------------------------------------------------- */

export type AuditOutcome = "ok" | "error";

/** One append-only audit record (`{ t, action, target?, outcome, detail? }`). */
export interface AuditEntry {
  /** ISO timestamp. */
  t: string;
  action: string;
  target?: string;
  outcome: AuditOutcome;
  detail?: string;
}

/* -------------------------------------------------------------------------- */
/* SFTP                                                                        */
/* -------------------------------------------------------------------------- */

export type SftpEntryType = "file" | "directory" | "symlink" | "other";

export interface SftpEntry {
  name: string;
  /** Absolute POSIX path. */
  path: string;
  type: SftpEntryType;
  /** Bytes. */
  size: number;
  /** Permission bits, e.g. 0o644. */
  mode: number;
  uid: number;
  gid: number;
  modifiedAt: IsoTimestamp;
  /** For symlinks. */
  linkTarget?: string;
  /**
   * For symlinks: the type of the path the link points at, resolved by
   * following the link. Undefined for broken links and non-symlinks.
   */
  linkTargetType?: SftpEntryType;
}

export interface SftpListing {
  path: string;
  entries: SftpEntry[];
}

export interface SftpTextFile {
  path: string;
  content: string;
  size: number;
  modifiedAt: IsoTimestamp;
}

export type TransferDirection = "upload" | "download" | "copy";

export type TransferState = "queued" | "running" | "done" | "error" | "cancelled";

export interface TransferSnapshot {
  id: string;
  serverId: string;
  direction: TransferDirection;
  remotePath: string;
  /** Base name only, never a full local path. */
  localName: string;
  bytesTotal: number;
  bytesDone: number;
  state: TransferState;
  error?: { code: string; message: string };
  startedAt?: IsoTimestamp;
  finishedAt?: IsoTimestamp;
  /** Copy transfers (T10c, additive): source/destination servers and path. */
  sourceServerId?: string;
  destinationServerId?: string;
  destinationPath?: string;
}

/* -------------------------------------------------------------------------- */
/* Files extras (T10c): preview, bookmarks, recents                            */
/* -------------------------------------------------------------------------- */

export type SftpPreviewKind = "image" | "text" | "metadata";

export interface SftpPreviewResult {
  kind: SftpPreviewKind;
  path: string;
  /** Image bytes (kind=image); MIME was sniffed from magic bytes in main. */
  data?: Uint8Array;
  mimeType?: string;
  /** Text chunk (kind=text). */
  content?: string;
  offset?: number;
  totalSize?: number;
  hasMore?: boolean;
  isTail?: boolean;
  /** Bytes of the chunk actually consumed as complete UTF-8 text (T10c r1). */
  consumedBytes?: number;
  /** Metadata-only preview (kind=metadata) and unsupported-image reason. */
  entry?: SftpEntry;
  reason?: string;
}

export interface SftpBookmark {
  id: string;
  serverId: string;
  path: string;
  name: string;
  kind: "folder" | "file";
  createdAt: IsoTimestamp;
}

export interface SftpRecentEntry {
  serverId: string;
  path: string;
  kind: "folder" | "file";
  openedAt: IsoTimestamp;
}

/* -------------------------------------------------------------------------- */
/* Tunnels (T7b)                                                               */
/* -------------------------------------------------------------------------- */

export interface TunnelSnapshot extends Tunnel {
  runtime: TunnelRuntime;
  /** T7b review r1: true when `bindHost` is `0.0.0.0` (reachable from the network). */
  exposed: boolean;
}

/* -------------------------------------------------------------------------- */
/* Wake-on-LAN (T7b)                                                           */
/* -------------------------------------------------------------------------- */

export interface WolWakeInput {
  mac: string;
  broadcast?: string;
  port?: number;
}

export interface WolWakeResult {
  sent: number;
}

/* -------------------------------------------------------------------------- */
/* Discovery (T7b)                                                             */
/* -------------------------------------------------------------------------- */

export interface DiscoveryInterface {
  name: string;
  address: string;
  netmask?: string;
  cidr?: string;
}

export interface DiscoveredHost {
  host: string;
  port: number;
  banner?: string;
  latencyMs: number;
  knownServerId?: string;
}

/** Secret store state surfaced to the renderer (never includes key material). */
export type SecretStoreMode = "test" | "safeStorage" | "passphrase";

export interface SecretsStatus {
  mode: SecretStoreMode;
  locked: boolean;
  backend?: string;
  /** T12a (additive): true when a passphrase has already been established
   * (the key-meta file exists); false on first run in passphrase mode. */
  initialized?: boolean;
  /** T12a (additive): remaining unlock lockout in ms (0/absent = may try). */
  retryAfterMs?: number;
}

/** T12a: result of `secrets:unlock` / `secrets:changePassphrase`. */
export interface SecretsUnlockResult {
  ok: boolean;
  retryAfterMs?: number;
}

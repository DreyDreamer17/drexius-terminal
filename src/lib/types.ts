import type { LayoutNode } from './splitTree';

export type AuthMethod = 'password' | 'key' | 'agent';

export interface Vault {
  id: string;
  name: string;
  kind: 'personal' | 'team';
  color?: string | null;
  description?: string | null;
  createdAt: number;
  role?: 'owner' | 'editor' | 'readonly' | string | null;
  relayUrl?: string | null;
}

export interface TeamVaultSyncResult {
  vaultId: string;
  pushed: number;
  pulled: number;
  role: string;
  lastSync: number;
}

export interface SerialPortInfo {
  portName: string;
  description?: string | null;
}

export interface SerialOpenOptions {
  portName: string;
  baudRate: number;
  dataBits?: number;
  parity?: 'none' | 'odd' | 'even' | 'mark' | 'space';
  stopBits?: 1 | 2;
  flowControl?: 'none' | 'software' | 'hardware';
}

export interface PairedDevice {
  id: string;
  deviceName: string;
  deviceType: string;
  ipAddress?: string | null;
  publicKey?: string | null;
  pairedAt: number;
  lastSync: number;
  deviceId?: string;
  revokedAt?: number | null;
}

export interface PairingHostInfo {
  pin: string;
  ip: string;
  port: number;
  deviceName: string;
  qrPayload: string;
}

export interface PairingJoinResult {
  success: boolean;
  serverDeviceName: string;
  vaultsCount: number;
  hostsCount: number;
  keysCount: number;
  snippetsCount: number;
  syncReady: boolean;
}

export interface LocalDeviceInfo {
  deviceName: string;
  os: string;
  ip: string;
}

export interface DiscoveredPairingHost {
  ip: string;
  port: number;
  deviceName: string;
  os: string;
  serverPublicKey: string;
}

export interface EncryptedTeamVaultBundle {
  version: number;
  format: string;
  vaultName: string;
  salt: string;
  nonce: string;
  ciphertext: string;
}

export interface Host {
  id: string;
  label: string;
  hostname: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  keychainId?: string | null;
  group?: string | null;
  tags: string[];
  color?: string | null;
  hasSecret: boolean;
  os?: string | null;
  jumpHostId?: string | null;
  proxyCommand?: string | null;
  vaultId?: string | null;
  startupCommand?: string | null;
}

export interface ParsedSshHost {
  id: string;
  label: string;
  hostname: string;
  port: number;
  username: string;
  identityFile?: string | null;
  proxyJump?: string | null;
  proxyCommand?: string | null;
  group?: string | null;
}

export interface TailscaleDevice {
  id: string;
  name: string;
  hostname: string;
  ip: string;
  ipv6?: string | null;
  os?: string | null;
  online: boolean;
  lastSeen?: string | null;
  tags: string[];
  tailscaleSsh: boolean;
  isSelf?: boolean;
}

export interface DockerContainer {
  id: string;
  names: string;
  image: string;
  status: string;
  state: string;
  ports: string;
  createdAt: string;
  command: string;
}

export type DeployPresetKind = 'laravel' | 'nodejs' | 'static' | 'docker' | 'custom';

export interface DeployProfile {
  id: string;
  name: string;
  hostId: string;
  preset: DeployPresetKind;
  repoUrl: string;
  branch: string;
  appDir: string;
  keepReleases: number;
  sharedFiles: string[];
  sharedDirs: string[];
  buildScript: string;
  postSwapScript: string;
  snippetIds: string[];
  variables: Record<string, string>;
  lastDeployedAt?: number | null;
  lastReleaseId?: string | null;
}

export interface DeployReleaseItem {
  id: string;
  path: string;
  isCurrent: boolean;
  isPrevious: boolean;
  commit: string;
  branch: string;
  subject: string;
}

export interface DeployReleaseState {
  appDir: string;
  currentReleaseId?: string | null;
  previousReleaseId?: string | null;
  releases: DeployReleaseItem[];
}

export interface DeployStepLog {
  step: string;
  title: string;
  status: 'ok' | 'error' | 'skipped' | string;
  output: string;
  durationMs: number;
}

export interface DeployRunRequest {
  hostId: string;
  repoUrl: string;
  branch: string;
  appDir: string;
  keepReleases: number;
  sharedFiles: string[];
  sharedDirs: string[];
  buildScript: string;
  postSwapScript: string;
  variables: Record<string, string>;
  profileId?: string | null;
}

export interface DeployRunResult {
  success: boolean;
  releaseId: string;
  releaseDir: string;
  steps: DeployStepLog[];
  state?: DeployReleaseState | null;
  error?: string | null;
}

/** Input for generating a key pair. There is deliberately no private-key
 *  field: `keychain_generate_and_save` generates *and* stores the key in Rust,
 *  so raw key material never crosses the IPC boundary. */
export interface KeygenRequest {
  label: string;
  username?: string | null;
  algorithm: 'ed25519' | 'rsa' | 'ecdsa';
  bits?: number | null;
  comment?: string | null;
  passphrase?: string | null;
  vaultId?: string | null;
}

/** What a generated key looks like from the UI side: metadata and the public
 *  half only. Use `readSecret` when the private key is genuinely needed. */
export interface GeneratedKeySaved {
  item: KeychainItem;
  publicKey: string;
  fingerprint: string;
  algorithm: string;
}

export interface HostSecret {
  password?: string | null;
  privateKey?: string | null;
  passphrase?: string | null;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  folder?: string | null;
  tags: string[];
  vaultId?: string | null;
  useCount?: number;
  lastUsedAt?: number;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  modified?: number | null;
  permissions?: number | null;
}

export interface Snapshot {
  hostId: string;
  sessionId?: string | null;
  cwd: string;
  lastCommand?: string | null;
  updatedAt: number;
}

export type SessionEvent =
  | { type: 'connected'; sessionId: string; fingerprint: string; banner?: string | null; os?: string | null }
  | { type: 'output'; data: Uint8Array | string }
  | { type: 'cwd'; path: string }
  | { type: 'disconnected'; reason: string; resumable: boolean };

export interface BridgeError {
  kind: string;
  message: string;
  fingerprint?: string | null;
}

export type PaneStatus = 'connecting' | 'connected' | 'disconnected' | 'hostkey' | 'error';

export type PaneKind = 'ssh' | 'local' | 'serial';

export interface Pane {
  id: string;
  hostId: string;
  /** Session kind. Defaults to 'local' when isLocal is true and no kind is set;
   *  'serial' connects through the native serial-port backend, not a PTY. */
  kind?: PaneKind;
  isLocal?: boolean;
  resume?: boolean;
  customShell?: string;
  /** Serial connection parameters — only valid when kind === 'serial'. */
  serialOptions?: SerialOpenOptions;
  /** Live backend session ID for reattaching across WebView/component remounts. */
  sessionId?: string | null;
  /** Startup command executed right after connection initializes (one-shot runtime only;
   *  stripped before persisting workspace state so app restarts do not re-execute it). */
  startupCommand?: string;
  /** Vault snippet ID associated with this pane (for header badge & saving layout presets).
   *  The command text stays in the encrypted vault and is resolved live when launching. */
  snippetId?: string;
  /** Display name of the snippet attached to this pane (for header badges & preset previews). */
  snippetName?: string;
  /** Directory to `cd` into once connected. Set when a pane is created by splitting another
   *  so the new shell starts where the focused one was. POSIX paths only. */
  initialCwd?: string;
  /** Per-pane terminal font size override (set via Ctrl+Scroll or Ctrl+=/-/0).
   *  When omitted, falls back to the global default terminal font size. */
  fontSize?: number;
}

export interface ActiveSshSession {
  sessionId: string;
  hostId: string;
  startedAt: number;
}

export type Layout =
  | 'single'
  | 'vertical'
  | 'horizontal'
  | 'grid'
  | 'main-left'
  | 'main-right'
  | 'main-top'
  | 'main-bottom'
  | '3-columns'
  | '3-rows'
  | '4-columns'
  | 'columns'
  | 'rows'
  /** A free-form arrangement described by a split tree rather than a named template. */
  | 'custom';

export interface PopoutWindowBounds {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface PopoutPaneEntry {
  pane: Pane;
  originTabId: string;
  title: string;
  bounds?: PopoutWindowBounds;
}

export interface LayoutPresetPane {
  hostId: string;
  isLocal?: boolean;
  label?: string;
  hostLabel?: string;
  color?: string | null;
  poppedOut?: boolean;
  popoutBounds?: PopoutWindowBounds;
  /** Live reference to a vault snippet to run when this pane opens (command body stays in vault). */
  snippetId?: string;
  /** Cached snippet label for preset previews and missing-snippet warnings. */
  snippetName?: string;
  /** Optional ad-hoc command to run on open when no vault snippet is referenced. */
  startupCommand?: string;
  /** Optional working directory to spawn this pane in. */
  initialCwd?: string;
}

export interface LayoutPreset {
  id: string;
  name: string;
  description?: string;
  createdAt: number;
  layout: Layout;
  /** Free-form geometry. Leaf `paneId`s are indices into `panes`. Absent on templates and on
   *  presets saved before split trees existed, which are rebuilt from `layout`. */
  tree?: LayoutNode;
  panes: LayoutPresetPane[];
  /** Optional tab title applied when this preset is loaded. Falls back to `name`. */
  tabName?: string;
  /** Additional detached panes popped out to secondary monitors when this layout preset was saved. */
  popoutPanes?: LayoutPresetPane[];
  isBuiltin?: boolean;
}

export type TabKind = 'terminal' | 'sftp';

export interface Tab {
  id: string;
  title: string;
  /** True when the user renamed this tab (or it was named by a preset's tabName).
   *  Custom titles are frozen: split/close handlers must not recompute them
   *  from the host label or pane count. See titleForPaneCount in layoutPresets.ts. */
  titleCustom?: boolean;
  color?: string | null;
  kind?: TabKind;
  sftpHostId?: string | null;
  sftpSessionId?: string | null;
  sftpLeftHostId?: string | null;
  sftpLeftSessionId?: string | null;
  sftpRightHostId?: string | null;
  sftpRightSessionId?: string | null;
  panes: Pane[];
  /** Where each pane sits. Authoritative when present and consistent with `panes`; see
   *  `ensureTree` in lib/splitTree.ts, which repairs or rebuilds it. */
  tree?: LayoutNode;
  /** Legacy named layout. Only used to build a `tree` for workspaces saved before split trees. */
  layout?: Layout;
  activePaneId: string;
}

export interface LocalDirResponse {
  currentPath: string;
  parentPath?: string | null;
  entries: FileEntry[];
}

export interface KeychainItem {
  id: string;
  label: string;
  username?: string | null;
  authMethod: AuthMethod;
  hasSecret: boolean;
  updatedAt: number;
  vaultId?: string | null;
}

export interface KeychainInput {
  id: string;
  label: string;
  username?: string | null;
  authMethod: AuthMethod;
  password?: string | null;
  privateKey?: string | null;
  passphrase?: string | null;
  vaultId?: string | null;
}

export interface DetectedLocalKey {
  path: string;
  filename: string;
  keyType: string;
  hasPublic: boolean;
  comment?: string | null;
}

export interface ConnectionLog {
  id: string;
  hostId?: string | null;
  hostLabel: string;
  username: string;
  hostname: string;
  startedAt: number;
  endedAt?: number | null;
  duration?: number | null;
  status: string;
  saved: boolean;
}

export interface KnownHost {
  host: string;
  port: number;
  fingerprint: string;
  addedAt: number;
}

export type TunnelType = 'local' | 'remote' | 'dynamic';

export interface TunnelConfig {
  id: string;
  label: string;
  hostId: string;
  forwardType: TunnelType;
  localHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  updatedAt?: number;
  vaultId?: string | null;
}

export interface ActiveTunnelInfo {
  id: string;
  running: boolean;
  bytesUp: number;
  bytesDown: number;
  error?: string | null;
  /** For remote forwards, the port the SSH server actually bound (may differ from the
   *  configured port when the server allocates an ephemeral port, e.g. requested port 0). */
  boundPort?: number;
}

export type AiBalanceStrategy = 'round_robin' | 'p2c' | 'random';

export interface AiProviderConfig {
  providerId: string;
  name: string;
  baseUrl: string;
  apiKeys: string[];
  selectedModel: string;
  modelsCache: string[];
  balanceStrategy: AiBalanceStrategy;
  enabled: boolean;
  updatedAt: number;
  useProxies?: boolean;
  proxyUrls?: string[];
  proxyStrategy?: AiBalanceStrategy;
  autoSshProxy?: boolean;
  autoSshHostId?: string;
}

export interface CommandHistoryItem {
  id: string;
  hostId?: string | null;
  hostLabel: string;
  command: string;
  cwd?: string | null;
  executedAt: number;
  starred: boolean;
  runCount?: number;
  /** Command executed immediately before this one in the same pane (sequence learning); null when unknown/none. */
  prevCommand?: string | null;
}

export interface ClipboardItem {
  id: string;
  content: string;
  charCount: number;
  lineCount: number;
  source?: string | null;
  copiedAt: number;
  pinned: boolean;
}

export interface OpencodeHostStatus {
  isRemote: boolean;
  hostId?: string | null;
  hostLabel?: string | null;
  installed: boolean;
  binaryPath?: string | null;
  models?: string[];
}

export type CloudProviderId = 'hetzner' | 'digitalocean' | 'proxmox';

export interface CloudInstance {
  id: string;
  provider: CloudProviderId;
  name: string;
  ip: string;
  ipv6?: string | null;
  status: string;
  online: boolean;
  region?: string | null;
  instanceType?: string | null;
  os?: string | null;
  tags: string[];
}

export interface CloudCredentials {
  hetznerToken?: string | null;
  digitaloceanToken?: string | null;
  proxmoxUrl?: string | null;
  proxmoxToken?: string | null;
  proxmoxInsecure?: boolean;
}

export interface NetbirdDevice {
  id: string;
  name: string;
  hostname: string;
  ip: string;
  os?: string | null;
  online: boolean;
  lastSeen?: string | null;
  tags: string[];
  direct: boolean;
  latency?: string | null;
  isSelf?: boolean;
}

export interface NetbirdImportPayload {
  hostname: string;
  ip: string;
  username: string;
  os?: string | null;
  vaultId: string;
}

export interface NetbirdCredentials {
  token?: string | null;
  managementUrl?: string | null;
}



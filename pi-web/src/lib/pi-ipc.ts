/**
 * Renderer transport over the Electron preload bridge.
 *
 * - unwrap() maps the main-process IpcResult onto the same error class the
 *   retired HTTP client produced, so AgentCommandError semantics (code,
 *   accepted) survive the transport swap unchanged.
 * - IpcAgentEventSource implements AgentEventSourceLike (the EventSource shape
 *   lib/agent-event-connection already abstracts), so the handshake/reconnect
 *   logic keeps working without modification.
 */
import type { AgentEventSourceLike } from "./agent-event-connection";

export type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string; accepted?: boolean; notFound?: boolean; status?: number; reason?: string; cwd?: string };

export type AgentEventFrame =
  | { kind: "open" }
  | { kind: "event"; data: string }
  | { kind: "closed" };

export class IpcError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly accepted?: boolean,
    public readonly notFound?: boolean,
  ) {
    super(message);
    this.name = "IpcError";
  }
}

export function unwrap<T>(result: IpcResult<T>): T {
  if (result.ok) return result.data;
  throw new IpcError(result.error, result.code, result.accepted, result.notFound);
}

export interface PiBridge {
  agentNew(body: unknown): Promise<IpcResult<{
    sessionId: string;
    data: unknown;
    model: { provider: string; modelId: string } | null;
    thinkingLevel?: string;
  }>>;
  agentCommand(sessionId: string, command: unknown): Promise<IpcResult<unknown>>;
  agentState(sessionId: string, options?: { systemPrompt?: boolean }): Promise<{ running: boolean; state?: unknown; error?: string; status?: number }>;
  agentLease(sessionId: string): Promise<{ running: boolean; awaitingInput: boolean; subagentsActive: boolean } | null>;
  agentRunning(): Promise<{
    sessionListVersion?: number;
    runningSessionIds: string[];
    awaitingInputSessionIds?: string[];
    completionNotificationSuppressedSessionIds?: string[];
    subagentsActiveSessionIds?: string[];
    sessionUiStateRevision?: number | null;
    serverNow?: number;
  }>;
  agentBashOutput(sessionId: string, path: string): Promise<IpcResult<{ output: string }>>;
  agentBashOutputDownload(sessionId: string, path: string): Promise<IpcResult<{ output: string }>>;
  subscribeAgentEvents(sessionId: string, onFrame: (frame: AgentEventFrame) => void): () => void;
  sessionsList(force?: boolean, summary?: boolean): Promise<unknown>;
  sessionsSearch(query: string): Promise<{ status: number; body?: unknown }>;
  sessionsGet(id: string, options?: { deferThinking?: boolean; deferMedia?: boolean; deferUploads?: boolean; tail?: number; force?: boolean; tree?: "summary" }): Promise<unknown>;
  sessionsContext(id: string, options?: { leafId?: string; deferThinking?: boolean; deferMedia?: boolean; deferUploads?: boolean; tail?: number; before?: string; through?: string }): Promise<unknown>;
  sessionsRename(id: string, name: string): Promise<unknown>;
  sessionsDelete(id: string): Promise<unknown>;
  sessionsDeleteBatch(ids: string[]): Promise<{ status: number; body: Record<string, unknown> }>;
  sessionsFork(id: string, options?: { side?: boolean; name?: string; cwd?: string }): Promise<{ status: number; body: Record<string, unknown> }>;
  sessionsStats(ids: string[]): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Desktop analog of the browser favicon badge: overlays the taskbar icon. null clears. */
  setTaskbarBadge(dataUrl: string | null): Promise<void>;
  sessionUiStateGet(): Promise<{ state?: unknown }>;
  sessionUiStatePost(request: unknown): Promise<{ state?: unknown; error?: string; reason?: string }>;
  sessionsAutoName(id: string, options?: { skipIfNamed?: boolean }): Promise<unknown>;
  sessionsThinking(id: string, entryId: string, blockIndex: number): Promise<unknown>;

  filesManage(target: string, type: "mkdir" | "move" | "delete", body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  filesWrite(filePath: string, body: { text: string; base: string }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  filesUploadCheck(directory: string, paths: string[]): Promise<{ status: number; body: Record<string, unknown> | null }>;
  filesUpload(directory: string, files: Array<{ name: string; path?: string; bytes: Uint8Array }>, conflict: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  onUploadProgress(listener: (progress: { done: number; total: number; fileName: string }) => void): () => void;
  subscribeFileWatch(filePath: string, onFrame: (frame: { event: string; data: Record<string, unknown> }) => void): () => void;
  terminalCreate(cwd: string, cols: number, rows: number, id?: string): Promise<{ status: number; body: { id?: string; error?: string } }>;
  terminalSubscribe(
    id: string,
    after: number | undefined,
    onEvent: (frame: { event: "output" | "exit" | "closed"; data: Record<string, unknown> }) => void,
  ): {
    ready: Promise<{
      status: number;
      body: { replay?: { type: "output"; data: string; offset: number; reset?: boolean } | null; exited?: boolean; exitCode?: number | null; error?: string };
    }>;
    stop(): void;
  };
  terminalWrite(id: string, data: string): Promise<boolean>;
  terminalResize(id: string, cols: number, rows: number): Promise<boolean>;
  terminalKill(id: string): Promise<boolean>;

  cwdValidate(cwd: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  cwdBrowse(path?: string): Promise<unknown>;
  defaultCwd(): Promise<{ cwd?: string; error?: string }>;
  starterProject(): Promise<{ cwd?: string; error?: string }>;
  home(): Promise<{ home?: string }>;
  openInExplorerAvailable(): Promise<{ supported: boolean; reason: string | null; platform: string }>;
  openInExplorer(request: string | { cwd: string } | { reveal: string }): Promise<{ ok: boolean; status: number; error?: string }>;
  projectTrustGet(cwd: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  projectTrustPost(cwd: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  worktreesGet(cwd: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  worktreesPost(body: { cwd?: string; branch?: string }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  worktreesDelete(body: { cwd?: string; path?: string; force?: boolean }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  gitStatus(cwd: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  gitDiff(cwd: string | null, path: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  fileIndex(cwd: string | null, q?: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  fileIndexBrowse(cwd: string | null, path: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;

  models(cwd: string | null, scope?: "all"): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsDefaultPut(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsConfigGet(): Promise<Record<string, unknown>>;
  modelsConfigPut(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsTest(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsDiscover(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsCatalog(q: string, provider: string, limit: number, baseUrl?: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsEnabledGet(cwd: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsEnabledPut(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  modelsCatalogRefresh(provider: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  /** Upstream's GET /api/auth/providers: both lists from one read; `providers` is kept for older callers. */
  authProviders(): Promise<{
    providers?: unknown[];
    oauthProviders?: { id: string }[];
    apiKeyProviders?: { id: string }[];
    providerNames?: Record<string, string>;
  }>;
  authAllProviders(): Promise<{ providers?: unknown[] }>;
  apiKeyStatus(provider: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  providerUsageQuery(providerId: string): Promise<unknown>;
  apiKeySet(provider: string, apiKey: string, serverUrl?: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  apiKeyDelete(provider: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  authLogout(provider: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  authLoginCode(provider: string, token: string, code: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subscribeAuthLogin(provider: string, onFrame: (frame: { event: string; data: Record<string, unknown> }) => void): () => void;
  appUpdate(): Promise<{ status: number; body: Record<string, unknown> | null }>;

  skillsList(cwd: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  skillsContent(cwd: string, filePath: string, document?: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  skillsToggle(cwd: string | null, filePath: string, disable: boolean): Promise<{ status: number; body: Record<string, unknown> | null }>;
  skillsBulkToggle(cwd: string | null, filePaths: string[], disable: boolean): Promise<{ status: number; body: Record<string, unknown> | null }>;
  skillsCheck(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  skillsInstall(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  skillsSearch(query: string, limit?: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  skillsUpdate(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  pluginsList(cwd: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  pluginsAction(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  pluginsCheck(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  webPluginsList(sessionId: string | null, cwd: string | null): Promise<{ status: number; body: { cards: string[] } | { error: string } }>;
  webPluginsModule(params: { sessionId?: string | null; cwd?: string | null; tool?: string | null; request?: string | null }): Promise<{ status: number; body: { code: string; version: string } | { error: string } }>;
  subagentsRun(id: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subagentsAction(id: string, body: { action?: string; message?: string }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subagentsProfilesList(cwd: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subagentsProfilesSave(body: { cwd: string; scope: string; profile: unknown }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subagentsProfilesToggle(body: { cwd: string; scope: string; name: string; enabled: boolean }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subagentsProfilesDelete(body: { cwd: string; scope: string; name: string }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subagentsSettingsGet(): Promise<{ status: number; body: Record<string, unknown> | null }>;
  subagentsSettingsPut(enabled?: boolean, maxConcurrent?: number): Promise<{ status: number; body: Record<string, unknown> | null }>;
  mcpOverview(cwd: string | null): Promise<{ status: number; body: Record<string, unknown> | null }>;
  mcpAction(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  mcpTest(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  mcpSignInStart(body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  mcpSignInStatus(flowId: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  mcpSignInPaste(flowId: string, redirectUrl: unknown): Promise<{ status: number; body: Record<string, unknown> | null }>;
  mcpSignInCancel(flowId: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  toolsSettingsGet(): Promise<{ status: number; body: Record<string, unknown> | null }>;
  toolsSettingsPut(changes: { enabled?: boolean; builtinTools?: string[]; codemode?: "automatic" | "always"; codemodeMode?: "on" | "only"; codemodeInlineBudget?: number | null }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  cacheMissNoticesGet(): Promise<{ status: number; body: { enabled?: boolean; error?: string } }>;
  cacheMissNoticesPut(enabled: boolean): Promise<{ status: number; body: { enabled?: boolean; error?: string } }>;
  noticesGet(): Promise<{ status: number; body: Record<string, unknown> | null }>;
  noticesPut(body: { key: string; shown: boolean }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  queueModesGet(): Promise<{ status: number; body: Record<string, unknown> | null }>;
  queueModesPut(body: { steeringMode?: "one-at-a-time" | "all"; followUpMode?: "one-at-a-time" | "all" }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  httpProxyGet(): Promise<{ status: number; body: Record<string, unknown> | null }>;
  httpProxyPut(body: { enabled: boolean; httpProxy?: string }): Promise<{ status: number; body: Record<string, unknown> | null }>;
  sessionExport(id: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  onMenuCommand(handler: (id: string) => void): () => void;
}

export function bridge(): PiBridge {
  const pi = (window as { pi?: PiBridge }).pi;
  if (!pi) throw new Error("Electron bridge (window.pi) is unavailable");
  return pi;
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

/** EventSource-shaped adapter over the OAuth login push channel. */
export class IpcAuthLoginSource {
  onmessage: ((event: { data: Record<string, unknown> }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private settled = false;

  constructor(provider: string) {
    this.unsubscribe = bridge().subscribeAuthLogin(provider, (frame) => {
      if (frame.event === "error" && frame.data.type === "startup") {
        this.onerror?.(new Event("error"));
        return;
      }
      // Terminal frames close the stream, mirroring SSE stream close.
      if (frame.data.type === "success" || frame.data.type === "error" || frame.data.type === "cancelled") {
        if (!this.settled) {
          this.settled = true;
          this.onmessage?.({ data: frame.data });
        }
        return;
      }
      this.onmessage?.({ data: frame.data });
    });
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}

/** EventSource-shaped adapter over the file-watch push channel. */
export class IpcFileWatchSource {
  onerror: ((event: unknown) => void) | null = null;
  // Always CLOSED: the push channel's only error state is "closed", so a
  // supervisor checking readyState === EventSource.CLOSED reopens on error.
  readonly readyState = 2;
  private listeners = new Map<string, Set<(event: { data: string }) => void>>();
  private unsubscribe: (() => void) | null = null;

  constructor(filePath: string, sourceSessionId?: string | null) {
    void sourceSessionId; // gating happens in main (allowed roots + session refs)
    this.unsubscribe = bridge().subscribeFileWatch(filePath, (frame) => {
      if (frame.event === "closed") {
        const set = this.listeners.get("error");
        if (set) {
          for (const listener of set) listener({ data: "" });
        }
        this.onerror?.(new Event("error"));
        return;
      }
      const set = this.listeners.get(frame.event);
      if (set) {
        for (const listener of set) listener({ data: JSON.stringify(frame.data ?? {}) });
      }
    });
  }

  addEventListener(eventName: string, listener: (event: { data: string }) => void): void {
    if (!this.listeners.has(eventName)) this.listeners.set(eventName, new Set());
    this.listeners.get(eventName)!.add(listener);
  }

  removeEventListener(eventName: string, listener: (event: { data: string }) => void): void {
    this.listeners.get(eventName)?.delete(listener);
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.listeners.clear();
  }
}
export class IpcAgentEventSource implements AgentEventSourceLike {
  readonly readyState: number = CONNECTING;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private disposed = false;

  constructor(sessionId: string) {
    this.unsubscribe = bridge().subscribeAgentEvents(sessionId, (frame) => {
      if (this.disposed) return;
      if (frame.kind === "open") {
        (this as { readyState: number }).readyState = OPEN;
      } else if (frame.kind === "event") {
        this.onmessage?.({ data: frame.data });
      } else if (frame.kind === "closed") {
        (this as { readyState: number }).readyState = CLOSED;
        this.onerror?.(new Event("error"));
      }
    });
  }

  close(): void {
    this.disposed = true;
    (this as { readyState: number }).readyState = CLOSED;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}

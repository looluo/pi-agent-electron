import { contextBridge, ipcRenderer } from "electron";
import type { PiBridge } from "../../pi-web/src/lib/pi-ipc";

/**
 * Typed renderer facade (spec Q8): resource APIs are named methods; agent
 * commands go through the single dispatch channel. Event push uses
 * subscribe/unsubscribe pairs that return disposers.
 */

export type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string; accepted?: boolean; notFound?: boolean; status?: number; reason?: string; cwd?: string };

type AgentEventFrame =
  | { kind: "open" }
  | { kind: "event"; data: string }
  | { kind: "closed" };

const token = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const api: PiBridge = {
  // agent
  agentNew: (body: unknown) => ipcRenderer.invoke("pi:agent:new", body),
  agentCommand: (sessionId: string, command: unknown) =>
    ipcRenderer.invoke("pi:agent:command", sessionId, command),
  agentState: (sessionId: string, options?: { systemPrompt?: boolean }) => ipcRenderer.invoke("pi:agent:state", sessionId, options),
  agentLease: (sessionId: string) => ipcRenderer.invoke("pi:agent:lease", sessionId),
  agentRunning: () => ipcRenderer.invoke("pi:agent:running"),
  agentBashOutput: (sessionId: string, path: string) =>
    ipcRenderer.invoke("pi:agent:bash-output", sessionId, path),
  agentBashOutputDownload: (sessionId: string, path: string) =>
    ipcRenderer.invoke("pi:agent:bash-output:download", sessionId, path),

  // agent events (EventSource-shaped push)
  subscribeAgentEvents(sessionId: string, onFrame: (frame: AgentEventFrame) => void): () => void {
    const subToken = token();
    const channel = `pi:agent-events:${sessionId}`;
    const handler = (_e: Electron.IpcRendererEvent, frame: AgentEventFrame) => onFrame(frame);
    ipcRenderer.on(channel, handler);
    void ipcRenderer.invoke("pi:agent:events:open", subToken, sessionId);
    return () => {
      ipcRenderer.removeListener(channel, handler);
      void ipcRenderer.invoke("pi:agent:events:close", subToken);
    };
  },

  // sessions
  sessionsList: (force?: boolean, summary?: boolean) => ipcRenderer.invoke("pi:sessions:list", force, summary),
  sessionsSearch: (query: string) => ipcRenderer.invoke("pi:sessions:search", query),
  sessionsGet: (id: string, options?: { deferThinking?: boolean; deferMedia?: boolean; deferUploads?: boolean; tail?: number; force?: boolean; tree?: "summary" }) =>
    ipcRenderer.invoke("pi:sessions:get", id, options),
  sessionsContext: (id: string, options?: { leafId?: string; deferThinking?: boolean; deferMedia?: boolean; deferUploads?: boolean; tail?: number; before?: string; through?: string }) =>
    ipcRenderer.invoke("pi:sessions:context", id, options),
  sessionsRename: (id: string, name: string) => ipcRenderer.invoke("pi:sessions:rename", id, name),
  sessionsDelete: (id: string) => ipcRenderer.invoke("pi:sessions:delete", id),
  sessionsDeleteBatch: (ids: string[]) => ipcRenderer.invoke("pi:sessions:delete:batch", ids),
  sessionUiStateGet: () => ipcRenderer.invoke("pi:sessions:ui-state:get"),
  sessionUiStatePost: (request: unknown) => ipcRenderer.invoke("pi:sessions:ui-state:post", request),
  sessionsFork: (id: string, options?: { side?: boolean; name?: string; cwd?: string }) => ipcRenderer.invoke("pi:sessions:fork", id, options),
  sessionsStats: (ids: string[]) => ipcRenderer.invoke("pi:sessions:stats", ids),
  setTaskbarBadge: (dataUrl: string | null) => ipcRenderer.invoke("pi:window:set-taskbar-badge", dataUrl),
  sessionsAutoName: (id: string, options?: { skipIfNamed?: boolean }) => ipcRenderer.invoke("pi:sessions:auto-name", id, options),
  sessionsThinking: (id: string, entryId: string, blockIndex: number) =>
    ipcRenderer.invoke("pi:sessions:thinking", id, entryId, blockIndex),

  // files: manage + write + upload + watch (GET goes through the pifile:// protocol)
  filesManage: (target: string, type: "mkdir" | "move" | "delete", body: unknown) =>
    ipcRenderer.invoke("pi:files:manage", target, type, body),
  filesWrite: (filePath: string, body: { text: string; base: string }) =>
    ipcRenderer.invoke("pi:files:write", filePath, body),
  filesUploadCheck: (directory: string, paths: string[]) =>
    ipcRenderer.invoke("pi:files:upload-check", directory, paths),
  filesUpload: (directory: string, files: Array<{ name: string; path?: string; bytes: Uint8Array }>, conflict: string | null) =>
    ipcRenderer.invoke("pi:files:upload", directory, files, conflict),
  onUploadProgress(listener: (progress: { done: number; total: number; fileName: string }) => void): () => void {
    const handler = (_e: Electron.IpcRendererEvent, payload: { event: string; data: { done: number; total: number; fileName: string } }) => {
      if (payload.event === "upload-progress") listener(payload.data);
    };
    ipcRenderer.on("pi:file-watch:progress", handler);
    return () => ipcRenderer.removeListener("pi:file-watch:progress", handler);
  },
  subscribeFileWatch(filePath: string, onFrame: (frame: { event: string; data: Record<string, unknown> }) => void): () => void {
    const subToken = token();
    const channel = `pi:file-watch:${subToken}`;
    const handler = (_e: Electron.IpcRendererEvent, frame: { event: string; data: Record<string, unknown> }) => onFrame(frame);
    ipcRenderer.on(channel, handler);
    void ipcRenderer.invoke("pi:file-watch:open", subToken, filePath);
    return () => {
      ipcRenderer.removeListener(channel, handler);
      void ipcRenderer.invoke("pi:file-watch:close", subToken);
    };
  },

  // ---- terminal (upstream terminal tabs) --------------------------------------
  terminalCreate: (cwd: string, cols: number, rows: number, id?: string) =>
    ipcRenderer.invoke("pi:terminal:create", cwd, cols, rows, id),
  terminalSubscribe: (
    id: string,
    after: number | undefined,
    onEvent: (frame: { event: "output" | "exit" | "closed"; data: Record<string, unknown> }) => void,
  ) => {
    const subToken = token();
    const channel = `pi:terminal:event:${subToken}`;
    const handler = (_e: Electron.IpcRendererEvent, frame: { event: "output" | "exit" | "closed"; data: Record<string, unknown> }) => onEvent(frame);
    ipcRenderer.on(channel, handler);
    const ready = ipcRenderer.invoke("pi:terminal:subscribe", subToken, id, after) as Promise<{
      status: number;
      body: { replay?: { type: "output"; data: string; offset: number; reset?: boolean } | null; exited?: boolean; exitCode?: number | null; error?: string };
    }>;
    return {
      ready,
      stop() {
        ipcRenderer.removeListener(channel, handler);
        void ipcRenderer.invoke("pi:terminal:unsubscribe", subToken);
      },
    };
  },
  terminalWrite: (id: string, data: string) => ipcRenderer.invoke("pi:terminal:write", id, data),
  terminalResize: (id: string, cols: number, rows: number) => ipcRenderer.invoke("pi:terminal:resize", id, cols, rows),
  terminalKill: (id: string) => ipcRenderer.invoke("pi:terminal:kill", id),

  // workspace
  cwdValidate: (cwd: string) => ipcRenderer.invoke("pi:cwd:validate", cwd),
  cwdBrowse: (path?: string) => ipcRenderer.invoke("pi:cwd:browse", path),
  defaultCwd: () => ipcRenderer.invoke("pi:default-cwd"),
  starterProject: () => ipcRenderer.invoke("pi:starter-project"),
  home: () => ipcRenderer.invoke("pi:home"),
  openInExplorerAvailable: () => ipcRenderer.invoke("pi:open-in-explorer:get"),
  openInExplorer: (request: string | { cwd: string } | { reveal: string }) => ipcRenderer.invoke("pi:open-in-explorer:post", request),
  projectTrustGet: (cwd: string | null) => ipcRenderer.invoke("pi:project-trust:get", cwd),
  projectTrustPost: (cwd: unknown) => ipcRenderer.invoke("pi:project-trust:post", cwd),
  worktreesGet: (cwd: string | null) => ipcRenderer.invoke("pi:worktrees:get", cwd),
  worktreesPost: (body: { cwd?: string; branch?: string }) => ipcRenderer.invoke("pi:worktrees:post", body),
  worktreesDelete: (body: { cwd?: string; path?: string; force?: boolean }) => ipcRenderer.invoke("pi:worktrees:delete", body),
  gitStatus: (cwd: string | null) => ipcRenderer.invoke("pi:git:status", cwd),
  gitDiff: (cwd: string | null, path: string | null) => ipcRenderer.invoke("pi:git:diff", cwd, path),
  fileIndex: (cwd: string | null, q?: string | null) => ipcRenderer.invoke("pi:file-index", cwd, q),
  fileIndexBrowse: (cwd: string | null, path: string | null) => ipcRenderer.invoke("pi:file-index:browse", cwd, path),

  // models & auth
  models: (cwd: string | null, scope?: "all") => ipcRenderer.invoke("pi:models", cwd, scope),
  modelsDefaultPut: (body: unknown) => ipcRenderer.invoke("pi:models:default:put", body),
  modelsConfigGet: () => ipcRenderer.invoke("pi:models-config:get"),
  modelsConfigPut: (body: unknown) => ipcRenderer.invoke("pi:models-config:put", body),
  modelsTest: (body: unknown) => ipcRenderer.invoke("pi:models-config:test", body),
  modelsDiscover: (body: unknown) => ipcRenderer.invoke("pi:models-config:discover", body),
  modelsCatalog: (q: string, provider: string, limit: number, baseUrl?: string) => ipcRenderer.invoke("pi:models-config:catalog", q, provider, limit, baseUrl ?? ""),
  modelsEnabledGet: (cwd: string | null) => ipcRenderer.invoke("pi:models:enabled:get", cwd),
  modelsEnabledPut: (body: unknown) => ipcRenderer.invoke("pi:models:enabled:put", body),
  modelsCatalogRefresh: (provider: string | null) => ipcRenderer.invoke("pi:models:catalog:refresh", provider),
  authProviders: () => ipcRenderer.invoke("pi:auth:providers"),
  authAllProviders: () => ipcRenderer.invoke("pi:auth:all-providers"),
  apiKeyStatus: (provider: string) => ipcRenderer.invoke("pi:auth:api-key:get", provider),
  providerUsageQuery: (providerId: string) => ipcRenderer.invoke("pi:provider-usage:query", providerId),
  apiKeySet: (provider: string, apiKey: string, serverUrl?: string) => ipcRenderer.invoke("pi:auth:api-key:set", provider, apiKey, serverUrl),
  apiKeyDelete: (provider: string) => ipcRenderer.invoke("pi:auth:api-key:delete", provider),
  authLogout: (provider: string) => ipcRenderer.invoke("pi:auth:logout", provider),
  authLoginCode: (provider: string, token: string, code: string) => ipcRenderer.invoke("pi:auth:login:code", provider, token, code),
  subscribeAuthLogin(provider: string, onFrame: (frame: { event: string; data: Record<string, unknown> }) => void): () => void {
    const subToken = token();
    const channel = `pi:auth-login:${subToken}`;
    const handler = (_e: Electron.IpcRendererEvent, frame: { event: string; data: Record<string, unknown> }) => onFrame(frame);
    ipcRenderer.on(channel, handler);
    void ipcRenderer.invoke("pi:auth:login:open", subToken, provider);
    return () => {
      ipcRenderer.removeListener(channel, handler);
      void ipcRenderer.invoke("pi:auth:login:close", subToken);
    };
  },
  appUpdate: () => ipcRenderer.invoke("pi:app-update"),

  // skills & plugins & export
  skillsList: (cwd: string | null) => ipcRenderer.invoke("pi:skills:list", cwd),
  skillsContent: (cwd: string, filePath: string, document?: string | null) =>
    ipcRenderer.invoke("pi:skills:content", cwd, filePath, document),
  skillsToggle: (cwd: string | null, filePath: string, disable: boolean) =>
    ipcRenderer.invoke("pi:skills:toggle", cwd, filePath, disable),
  skillsBulkToggle: (cwd: string | null, filePaths: string[], disable: boolean) =>
    ipcRenderer.invoke("pi:skills:bulk-toggle", cwd, filePaths, disable),
  skillsCheck: (body: unknown) => ipcRenderer.invoke("pi:skills:check", body),
  skillsInstall: (body: unknown) => ipcRenderer.invoke("pi:skills:install", body),
  skillsSearch: (query: string, limit?: unknown) => ipcRenderer.invoke("pi:skills:search", query, limit),
  skillsUpdate: (body: unknown) => ipcRenderer.invoke("pi:skills:update", body),
  pluginsList: (cwd: string | null) => ipcRenderer.invoke("pi:plugins:list", cwd),
  pluginsAction: (body: unknown) => ipcRenderer.invoke("pi:plugins:action", body),
  pluginsCheck: (body: unknown) => ipcRenderer.invoke("pi:plugins:check", body),
  webPluginsList: (sessionId: string | null, cwd: string | null) =>
    ipcRenderer.invoke("pi:web-plugins:list", sessionId, cwd),
  webPluginsModule: (params: { sessionId?: string | null; cwd?: string | null; tool?: string | null; request?: string | null }) =>
    ipcRenderer.invoke("pi:web-plugins:module", params),

  // subagents
  subagentsRun: (id: string) => ipcRenderer.invoke("pi:subagents:run", id),
  subagentsAction: (id: string, body: { action?: string; message?: string }) =>
    ipcRenderer.invoke("pi:subagents:action", id, body),
  subagentsProfilesList: (cwd: string) => ipcRenderer.invoke("pi:subagents:profiles:list", cwd),
  subagentsProfilesSave: (body: { cwd: string; scope: string; profile: unknown }) =>
    ipcRenderer.invoke("pi:subagents:profiles:save", body),
  subagentsProfilesToggle: (body: { cwd: string; scope: string; name: string; enabled: boolean }) =>
    ipcRenderer.invoke("pi:subagents:profiles:toggle", body),
  subagentsProfilesDelete: (body: { cwd: string; scope: string; name: string }) =>
    ipcRenderer.invoke("pi:subagents:profiles:delete", body),
  subagentsSettingsGet: () => ipcRenderer.invoke("pi:subagents:settings:get"),
  subagentsSettingsPut: (enabled?: boolean, maxConcurrent?: number) => ipcRenderer.invoke("pi:subagents:settings:put", enabled, maxConcurrent),

  // mcp (Settings › MCP, ADR 0006)
  mcpOverview: (cwd: string | null) => ipcRenderer.invoke("pi:mcp:overview", cwd),
  mcpAction: (body: unknown) => ipcRenderer.invoke("pi:mcp:action", body),
  mcpTest: (body: unknown) => ipcRenderer.invoke("pi:mcp:test", body),
  mcpSignInStart: (body: unknown) => ipcRenderer.invoke("pi:mcp:sign-in:start", body),
  mcpSignInStatus: (flowId: string) => ipcRenderer.invoke("pi:mcp:sign-in:status", flowId),
  mcpSignInPaste: (flowId: string, redirectUrl: unknown) => ipcRenderer.invoke("pi:mcp:sign-in:paste", flowId, redirectUrl),
  mcpSignInCancel: (flowId: string) => ipcRenderer.invoke("pi:mcp:sign-in:cancel", flowId),

  // tools settings
  toolsSettingsGet: () => ipcRenderer.invoke("pi:tools:settings:get"),
  toolsSettingsPut: (changes: { enabled?: boolean; builtinTools?: string[]; codemode?: "automatic" | "always"; codemodeMode?: "on" | "only"; codemodeInlineBudget?: number | null }) =>
    ipcRenderer.invoke("pi:tools:settings:put", changes),
  cacheMissNoticesGet: (): Promise<{ status: number; body: { enabled?: boolean; error?: string } }> =>
    ipcRenderer.invoke("pi:settings:cache-miss-notices:get"),
  cacheMissNoticesPut: (enabled: boolean): Promise<{ status: number; body: { enabled?: boolean; error?: string } }> =>
    ipcRenderer.invoke("pi:settings:cache-miss-notices:put", enabled),
  noticesGet: () => ipcRenderer.invoke("pi:settings:notices:get"),
  noticesPut: (body: { key: string; shown: boolean }) => ipcRenderer.invoke("pi:settings:notices:put", body),
  queueModesGet: () => ipcRenderer.invoke("pi:settings:queue-modes:get"),
  queueModesPut: (body: { steeringMode?: "one-at-a-time" | "all"; followUpMode?: "one-at-a-time" | "all" }) =>
    ipcRenderer.invoke("pi:settings:queue-modes:put", body),
  httpProxyGet: () => ipcRenderer.invoke("pi:settings:http-proxy:get"),
  httpProxyPut: (body: { enabled: boolean; httpProxy?: string }) => ipcRenderer.invoke("pi:settings:http-proxy:put", body),
  sessionExport: (id: string) => ipcRenderer.invoke("pi:sessions:export", id),
  onMenuCommand(listener: (id: string) => void): () => void {
    const handler = (_e: Electron.IpcRendererEvent, id: string) => {
      listener(id);
    };
    ipcRenderer.on("pi:menu:command", handler);
    return () => ipcRenderer.removeListener("pi:menu:command", handler);
  },
};

contextBridge.exposeInMainWorld("pi", api);

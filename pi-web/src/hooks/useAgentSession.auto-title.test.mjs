import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Port of agegr/pi-web PR #45 (automatic session titles, never accepted
// upstream). Automatic naming runs in the main process (`AgentSessionWrapper`
// on `agent_end`, opted in by `startRpcSession` for normal sessions only) so
// sessions finishing after the user switches tabs still get titled. The active
// renderer view updates immediately via `session_info_changed`; background
// sessions update via `invalidateSessionListCache()` + catalog polling.
const useAgentSessionSource = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const chatWindowSource = await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
const sessionChatPanelSource = await readFile(new URL("../components/SessionChatPanel.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8");
const wrapperSource = await readFile(new URL("../lib/agent-session-wrapper.ts", import.meta.url), "utf8");
const rpcManagerSource = await readFile(new URL("../lib/rpc-manager.ts", import.meta.url), "utf8");
const serviceSource = await readFile(new URL("../../../electron/main/services/sessions.ts", import.meta.url), "utf8");
const ipcSource = await readFile(new URL("../../../electron/main/ipc.ts", import.meta.url), "utf8");
const preloadSource = await readFile(new URL("../../../electron/preload/index.ts", import.meta.url), "utf8");

test("manual auto-name IPC preserves the skipIfNamed guard before and after generation", () => {
  const autoNameSource = serviceSource.slice(
    serviceSource.indexOf("export async function sessionsAutoName"),
    serviceSource.indexOf("/** Port of app/api/sessions/[id]/entries"),
  );

  assert.match(autoNameSource, /options: \{ skipIfNamed\?: boolean \} = \{\}/);
  assert.match(autoNameSource, /if \(options\.skipIfNamed\)/);
  assert.match(autoNameSource, /getSessionName\(\)/);
  assert.match(autoNameSource, /skipped: true as const, title: currentName/);
  // skipIfNamed returns before startRpcSession, so a named session never spins one up.
  assert.ok(
    autoNameSource.indexOf("skipped: true as const, title: currentName")
      < autoNameSource.indexOf("startRpcSession"),
  );
  // Also re-checks after generateSessionTitle so a concurrent rename is never clobbered.
  assert.ok(
    autoNameSource.indexOf("generateSessionTitle")
      < autoNameSource.indexOf("skipped: true as const, title: latestName"),
  );
  assert.match(autoNameSource, /generateSessionTitle\(session\.inner/);
  assert.match(
    ipcSource,
    /"pi:sessions:auto-name", \(_e, id: string, options\?: \{ skipIfNamed\?: boolean \}\) => guard\(\(\) => sessionsAutoName\(id, options\)\)\)/,
  );
  assert.match(
    preloadSource,
    /sessionsAutoName: \(id: string, options\?: \{ skipIfNamed\?: boolean \}\) => ipcRenderer\.invoke\("pi:sessions:auto-name", id, options\)/,
  );
});

test("main-process wrapper drives automatic naming on agent_end for normal sessions only", () => {
  const subagentRegisterSource = rpcManagerSource.slice(
    rpcManagerSource.indexOf("const SUBAGENT_CONTROLLER = createSubagentController"),
    rpcManagerSource.indexOf("export function getSubagentRun"),
  );
  const startRpcWrapperSource = rpcManagerSource.slice(
    rpcManagerSource.indexOf("const wrapper = new AgentSessionWrapper(inner, {", rpcManagerSource.indexOf("export async function startRpcSession")),
    rpcManagerSource.indexOf("const realSessionId = inner.sessionId"),
  );
  const agentEndSource = wrapperSource.slice(
    wrapperSource.indexOf('if (event.type === "agent_end")'),
    wrapperSource.indexOf('if (event.type === "session_info_changed")'),
  );

  // Normal sessions enable autoName; subagents and side chats do not.
  assert.match(startRpcWrapperSource, /autoName: !subagentResources && !isSideChat/);
  assert.doesNotMatch(subagentRegisterSource, /autoName:/);
  assert.match(agentEndSource, /this\.maybeAutoName\(\);/);
  assert.match(wrapperSource, /generateSessionTitle/);
});

test("renderer reflects session_info_changed without duplicating title generation calls", () => {
  const sessionInfoChangedSource = useAgentSessionSource.slice(
    useAgentSessionSource.indexOf('case "session_info_changed"'),
    useAgentSessionSource.indexOf("handleAgentEventRef.current = handleAgentEvent;"),
  );

  assert.match(sessionInfoChangedSource, /onTitleGenerated\?\.\(sid, event\.name\.trim\(\)\)/);
  // Dependency array includes onTitleGenerated so handleAgentEvent never holds a stale callback.
  assert.match(sessionInfoChangedSource, /onTitleGenerated/);
  // Renderer no longer calls window.pi.sessionsAutoName directly (main process owns auto-naming).
  assert.doesNotMatch(useAgentSessionSource, /sessionsAutoName/);
});

test("generated titles refresh the sidebar without the manual naming status", () => {
  const titleSource = appShellSource.slice(
    appShellSource.indexOf("  const handleTitleGenerated = useCallback"),
    appShellSource.indexOf("  const handleExplorerRefresh = useCallback"),
  );

  assert.match(titleSource, /setRefreshKey\(\(key\) => key \+ 1\)/);
  assert.match(titleSource, /activeSessionIdRef\.current !== sessionId/);
  assert.match(titleSource, /name: title/);
  assert.match(titleSource, /toolbarFeedRef\.current\?\.renameSession\(sessionId, title\)/);
  // Silent path: no autoNameStatus transitions on automatic generation.
  assert.doesNotMatch(titleSource, /setAutoNameStatus/);
  assert.match(appShellSource, /onTitleGenerated=\{handleTitleGenerated\}/);
  assert.match(sessionChatPanelSource, /"onTitleGenerated"/);
  assert.match(chatWindowSource, /onTitleGenerated, onAttentionNeeded/);
  assert.match(chatWindowSource, /onAgentEnd: wrappedOnAgentEnd, onSessionEnded, onToolEnd, onTitleGenerated/);
});

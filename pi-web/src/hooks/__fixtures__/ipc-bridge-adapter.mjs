// Fork test fixture: adapts the upstream HTTP-mock harness to this fork's
// typed IPC bridge. The ported VM-scripted hook tests (send-recovery,
// hidden-page-stream, agent-phase, …) mock `globalThis.fetch` against the
// upstream /api routes and assert on the request URL list, and drive the
// event stream through a `globalThis.EventSource` mock. The hook here calls
// window.pi.* / bridge().subscribeAgentEvents instead; installIpcBridgeAdapter()
// wires each bridge method onto the same fetch mock and the same EventSource
// mock, so every URL-based assertion keeps its upstream meaning untouched.

/** The window.pi + bridge() surface useAgentSession, agent-client and
 *  IpcAgentEventSource call. */
export function installIpcBridgeAdapter() {
  const call = async (url, init) => {
    const response = await globalThis.fetch(url, init);
    if (!response.ok) return null;
    return response.json();
  };
  const agent = {
    // GET /api/agent/[id]?systemPrompt=0 (slim status) or /api/sessions/[id]/state (mount state).
    agentState: async (sessionId, options) => {
      const url = options?.systemPrompt
        ? `/api/sessions/${encodeURIComponent(sessionId)}/state`
        : `/api/agent/${encodeURIComponent(sessionId)}?systemPrompt=0`;
      const response = await globalThis.fetch(url);
      const body = await response.json().catch(() => null);
      if (!response.ok) return { running: false, status: response.status, error: body?.error ?? `HTTP ${response.status}` };
      return body;
    },
    // POST /api/agent/[id]/lease — the lease reply body, unwrapped.
    agentLease: (sessionId) => call(`/api/agent/${encodeURIComponent(sessionId)}/lease`, { method: "POST" }),
    // POST /api/agent/[id] — commands; the mock answers {success, data}.
    agentCommand: async (sessionId, command) => {
      const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) };
      const response = await globalThis.fetch(`/api/agent/${encodeURIComponent(sessionId)}`, init);
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body.error) return { ok: false, status: response.status, error: body.error ?? `HTTP ${response.status}`, code: body.code, accepted: body.accepted, ...body };
      return { ok: true, data: body.data ?? null };
    },
    // /api/agent/new — the fork's bridge takes the ensure_session command
    // object; the route answers the fresh session id either way.
    agentNew: async (payload) => {
      if (payload && typeof payload === "object") {
        // The fork's bridge: IpcResult envelope around the route's body.
        const response = await globalThis.fetch("/api/agent/new", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        });
        const body = await response.json().catch(() => null);
        return response.ok ? { ok: true, data: body } : { ok: false, error: body?.error ?? `HTTP ${response.status}` };
      }
      const query = payload ? `?cwd=${encodeURIComponent(payload)}` : "";
      return call(`/api/agent/new${query}`);
    },
    // GET /api/models
    models: async (cwd, scope) => {
      const params = new URLSearchParams();
      if (scope === "all") params.set("scope", "all");
      if (cwd) params.set("cwd", cwd);
      const query = params.toString();
      const response = await globalThis.fetch(`/api/models${query ? `?${query}` : ""}`);
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    modelsDefaultPut: async (body) => {
      const response = await globalThis.fetch("/api/models/default", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    webPluginsList: async (sessionId, cwd) => {
      const params = new URLSearchParams();
      if (sessionId) params.set("session", sessionId);
      if (cwd) params.set("cwd", cwd);
      const query = params.toString();
      const response = await globalThis.fetch(`/api/web-plugins${query ? `?${query}` : ""}`);
      const body = await response.json().catch(() => null);
      return { status: response.status, body: body && Array.isArray(body.cards) ? body : { cards: [] } };
    },
    sessionsGet: async (sessionId, options = {}) => {
      const params = new URLSearchParams({ format: "summary" });
      if (options.deferUploads) params.set("deferUploads", "1");
      if (options.force) params.set("force", "1");
      if (options.tail) params.set("tail", String(options.tail));
      const response = await globalThis.fetch(`/api/sessions/${encodeURIComponent(sessionId)}?${params.toString()}`);
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        return {
          ...(response.status === 404 ? { notFound: true } : {}),
          status: response.status,
          error: `HTTP ${response.status}`,
        };
      }
      return body;
    },
    // GET /api/sessions/[id]/context — pagination options ride the query.
    sessionsContext: (sessionId, options = {}) => {
      const params = new URLSearchParams();
      if (options.before) params.set("before", options.before);
      if (options.leafId) params.set("leafId", options.leafId);
      if (options.tail) params.set("tail", String(options.tail));
      if (options.through) params.set("through", options.through);
      if (options.deferThinking) params.set("deferThinking", "1");
      if (options.deferMedia) params.set("deferMedia", "1");
      if (options.deferUploads) params.set("deferUploads", "1");
      const query = params.toString();
      return call(`/api/sessions/${encodeURIComponent(sessionId)}/context${query ? `?${query}` : ""}`);
    },
    sessionsAutoName: (sessionId) => call(`/api/sessions/${encodeURIComponent(sessionId)}/auto-name`, { method: "POST" }),
    agentRunning: () => call("/api/agent/running"),
    // The event stream: an EventSource the tests can drive, translated into
    // IpcAgentEventSource frames (open / event / closed).
    subscribeAgentEvents: (sessionId, onFrame) => {
      const source = new globalThis.EventSource(`/api/agent/${encodeURIComponent(sessionId)}/events?holder=electron-main&outputDeltas=1`);
      let opened = false;
      source.onmessage = (message) => {
        // The mock flips readyState to 1 inside emit(); mirror the first
        // message as the IPC open frame.
        if (!opened) { opened = true; onFrame({ kind: "open" }); }
        onFrame({ kind: "event", data: message.data });
      };
      source.onerror = () => onFrame({ kind: "closed" });
      return () => source.close();
    },
  };
  globalThis.window ??= new EventTarget();
  globalThis.window.pi = agent;
  globalThis.__piIpcBridge = agent;
  return agent;
}

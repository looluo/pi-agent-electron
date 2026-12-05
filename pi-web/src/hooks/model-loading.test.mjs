import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { deferred, jiti, refusal, renderHook, renderSession, settle } from "./__fixtures__/agent-session-harness.mjs";

// useSessionModels loads the folder's model list on mount, and again for each
// modelsRefreshKey, retrying a failed load after 2, 5 and 10 seconds. The hook is
// rendered on the hook shim against a stub `window.pi.models` IPC bridge, with
// mocked timers for the waits.

const { useSessionModels } = await jiti.import("../useSessionModels.ts");

// useSessionModels' MODELS_RETRY_DELAYS_MS.
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

async function setup(t, fetchImpl, { initialChoices = null, sessionId = null } = {}) {
  const savedWindow = globalThis.window;
  const savedFetch = globalThis.fetch;
  mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const runModels = async (cwd) => {
    attempts++;
    const url = cwd ? `/api/models?cwd=${encodeURIComponent(cwd)}` : "/api/models";
    const answer = await fetchImpl(url, {});
    if (answer && typeof answer.json === "function") {
      const status = typeof answer.status === "number" ? answer.status : answer.ok ? 200 : 500;
      const body = status >= 200 && status < 300
        ? await answer.json()
        : await answer.json().catch(() => null);
      return { status, body };
    }
    return answer;
  };
  globalThis.window = Object.assign(new EventTarget(), {
    pi: { models: runModels },
  });
  let props = {
    isNew: true,
    session: null,
    newSessionCwd: "/project",
    context: undefined,
    initialChoices,
    modelsRefreshKey: 0,
    onNewSessionChoicesChange: undefined,
    addNotice() {},
    sessionIdRef: { current: sessionId },
    ensuringNewSessionRef: { current: null },
    agentRunningRef: { current: false },
    bashRunningRef: { current: false },
    sessionHookMountedRef: { current: true },
    loadSessionRef: { current: async () => null },
  };
  const hook = renderHook(useSessionModels, props);
  let tornDown = false;
  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    hook.unmount();
    mock.timers.reset();
    await settle();
    globalThis.fetch = savedFetch;
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  };
  t.after(teardown);
  const step = async () => { await settle(); hook.flush(); };
  const tick = async (ms) => { mock.timers.tick(ms); await step(); };
  // A new modelsRefreshKey: the load under way is cancelled and another starts.
  const refresh = () => { props = { ...props, modelsRefreshKey: props.modelsRefreshKey + 1 }; hook.rerender(props); };
  await step();
  return { hook, step, tick, refresh, teardown, attempts: () => attempts, result: () => hook.result };
}

/** Waits out each retry delay: no attempt a moment before it ends, the next one once it has. */
async function retries(state, delays, check) {
  for (const ms of delays) {
    const before = state.attempts();
    await state.tick(ms - 1);
    assert.equal(state.attempts(), before, `nothing before ${ms} ms`);
    await state.tick(1);
    assert.equal(state.attempts(), before + 1, `the next attempt after ${ms} ms`);
    check?.(state.attempts());
  }
}

/** A load that never answers (Electron IPC has no AbortSignal on invoke). */
const unanswered = () => new Promise(() => {});

test("model-load failures stay visible through bounded retries and clear on recovery", async (t) => {
  for (const [fetchImpl, expected] of [
    [async () => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"],
    [async () => Response.json({ error: "Access denied" }, { status: 403 }), "Access denied"],
    [async () => new Response("Unavailable", { status: 503 }), "Failed to load models (HTTP 503)"],
    [async () => ({ ok: true, json: async () => { throw new SyntaxError("Invalid JSON"); } }), "Invalid JSON"],
  ]) {
    const state = await setup(t, fetchImpl);
    const shown = () => {
      assert.equal(state.result().modelError, expected);
      assert.equal(state.result().modelsMissingCwd, null);
    };
    assert.equal(state.attempts(), 1);
    shown();
    await retries(state, RETRY_DELAYS_MS, shown);
    await state.tick(60_000);
    assert.equal(state.attempts(), 4, "three retries, then no more");
    await state.teardown();
  }

  let attempts = 0;
  const recovered = await setup(t, async () => {
    if (++attempts === 1) throw new TypeError("Failed to fetch");
    return Response.json({
      models: { "custom:test": "Test" },
      modelList: [{ provider: "custom", id: "test", name: "Test" }],
      defaultModel: { provider: "custom", modelId: "test" },
      thinkingLevelPins: { "custom/test": "high" },
    });
  });
  assert.equal(recovered.result().modelError, "Failed to fetch");
  await retries(recovered, [2_000]);
  await recovered.tick(60_000);
  assert.equal(attempts, 2);
  assert.equal(recovered.result().modelError, null);
  assert.equal(recovered.result().modelList[0].id, "test");
  assert.equal(recovered.result().newSessionDefaultModel.modelId, "test");
  assert.equal(recovered.result().displayThinkingLevel, "high");
});

test("a folder that no longer exists is reported as such, not as a model error (#1422)", async (t) => {
  let attempts = 0;
  const state = await setup(t, async () => {
    if (++attempts <= 2) {
      return Response.json({ error: "Directory does not exist: /old/app", reason: "cwd-missing", cwd: "/old/app" }, { status: 400 });
    }
    return Response.json({ models: {}, modelList: [] });
  });
  const shown = () => [state.result().modelsMissingCwd, state.result().modelError];
  assert.deepEqual(shown(), ["/old/app", null]);
  await retries(state, [2_000]);
  assert.deepEqual(shown(), ["/old/app", null]);
  await retries(state, [5_000]);
  assert.equal(attempts, 3);
  assert.deepEqual(shown(), [null, null]);
});

test("a model load that succeeds never clears the folder a refused prompt reported (#1422)", async (t) => {
  t.mock.method(console, "error", () => {});
  // A load answered from a removed worktree's main repo succeeds while the folder
  // is still gone: the composer keeps naming it.
  const session = await renderSession(t, {
    server: {
      commands: {
        prompt: () => refusal("Directory does not exist: /old/app", 409, { reason: "cwd-missing", cwd: "/old/app", code: "prompt_rejected", accepted: false }),
      },
    },
  });
  await session.hook.result.handleSend("hello");
  await session.step();
  assert.equal(session.hook.result.missingCwd, "/old/app");
  const loads = () => session.requests.filter((request) => request.url.startsWith("/api/models")).length;
  const before = loads();
  session.rerender({ modelsRefreshKey: 1 });
  await session.step();
  assert.equal(loads(), before + 1);
  assert.equal(session.hook.result.modelError, null);
  assert.equal(session.hook.result.missingCwd, "/old/app");
});

test("cancelling model loads prevents state writes and further retries", async (t) => {
  // A read under way when the load is cancelled: its answer (or its error) is dropped.
  for (const status of [200, 403]) {
    const first = deferred();
    let calls = 0;
    const state = await setup(t, async () => {
      if (++calls > 1) return unanswered();
      return first.promise;
    });
    state.refresh();
    await state.step();
    first.resolve(status === 200
      ? Response.json({ models: { "custom:test": "Test" }, modelList: [{ provider: "custom", id: "test", name: "Test" }] })
      : Response.json({ error: "Access denied" }, { status: 403 }));
    await state.step();
    await state.tick(60_000);
    assert.equal(state.result().modelError, null, String(status));
    assert.equal(state.result().modelsMissingCwd, null, String(status));
    assert.equal(state.attempts(), 2, "only the new load's request, no retry of the cancelled one");
    await state.teardown();
  }

  // An answer that lands just as the load is cancelled.
  const answered = deferred();
  let lateCalls = 0;
  const late = await setup(t, async () => {
    if (++lateCalls > 1) return unanswered();
    return { ok: true, status: 200, json: () => answered.promise.then((cancel) => {
      cancel();
      return { models: { "custom:test": "Test" }, modelList: [{ provider: "custom", id: "test", name: "Test" }] };
    }) };
  });
  answered.resolve(late.refresh);
  await late.step();
  assert.equal(lateCalls, 2);
  assert.deepEqual(late.result().modelList, []);
  assert.deepEqual(late.result().modelNames, {});
  assert.equal(late.result().modelError, null);
  await late.teardown();

  // A retry waiting out its delay when the load is cancelled.
  const waiting = await setup(t, async () => { throw new TypeError("Failed to fetch"); });
  assert.equal(waiting.attempts(), 1);
  waiting.hook.unmount();
  await waiting.tick(60_000);
  assert.equal(waiting.attempts(), 1);
});

test("a picked model the folder offers keeps its pinned reasoning level; one it does not list goes back to automatic", async (t) => {
  const catalog = {
    models: { "custom:test": "Test", "custom:fast": "Fast" },
    modelList: [{ provider: "custom", id: "test", name: "Test" }, { provider: "custom", id: "fast", name: "Fast" }],
    defaultModel: { provider: "custom", modelId: "test" },
    thinkingLevelPins: { "custom/test": "high", "custom/fast": "low" },
  };
  // Carried over from the composer this one replaced, and offered here.
  const fast = { provider: "custom", modelId: "fast" };
  const offered = await setup(t, async () => Response.json(catalog), { initialChoices: { model: fast, thinkingLevel: null } });
  assert.equal(offered.result().newSessionModelOverrideRef.current, fast);
  assert.equal(offered.result().newSessionModel, fast);
  assert.equal(offered.result().displayThinkingLevel, "low");
  await offered.teardown();

  // A model another project scoped in that this one does not list.
  const missing = await setup(t, async () => Response.json(catalog), { initialChoices: { model: { provider: "other", modelId: "gone" }, thinkingLevel: null } });
  assert.equal(missing.result().newSessionModelOverrideRef.current, null);
  assert.equal(missing.result().newSessionModel, null);
  assert.equal(missing.result().displayThinkingLevel, "high");
  await missing.teardown();

  // A failed load answers 200 with no models (withSafeModelLoadFailure): nothing to compare with, the pick stays.
  const failed = await setup(t, async () => Response.json({ models: {}, modelList: [], defaultModel: null, modelError: "Models could not be loaded" }), { initialChoices: { model: fast, thinkingLevel: null } });
  assert.equal(failed.result().newSessionModelOverrideRef.current, fast);
  assert.equal(failed.result().newSessionModel, fast);
  await failed.teardown();

  // Once the session exists it keeps whatever it was started with.
  const started = await setup(t, async () => Response.json(catalog), { initialChoices: { model: { provider: "other", modelId: "gone" }, thinkingLevel: null }, sessionId: "live" });
  assert.deepEqual(started.result().newSessionModelOverrideRef.current, { provider: "other", modelId: "gone" });
});

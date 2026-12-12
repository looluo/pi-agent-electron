import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { getSessionListVersion } = await jiti.import("./session-reader.ts");

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createFakeInner({ sessionId = "session-auto-title", initialName = undefined } = {}) {
  let name = initialName;
  const listeners = new Set();
  const emit = (event) => {
    for (const listener of listeners) listener(event);
  };
  return {
    emit,
    getName: () => name,
    inner: {
      sessionId,
      isBashRunning: false,
      isStreaming: false,
      extensionRunner: {},
      sessionManager: {
        getCwd: () => "/tmp",
        getSessionName: () => name,
        getEntries: () => [],
      },
      setSessionName(nextName) {
        name = nextName;
        emit({ type: "session_info_changed", name });
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      systemPrompt: "",
      agent: { state: {} },
      getContextUsage: () => null,
      getSteeringMessages: () => [],
      getFollowUpMessages: () => [],
      clearQueue: () => ({ steering: [], followUp: [] }),
      prompt: () => Promise.resolve(),
      dispose() {},
    },
  };
}

test("names an unnamed session on agent_end even with no renderer stream attached (background run)", async (t) => {
  const fake = createFakeInner();
  let calls = 0;
  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: async () => {
      calls += 1;
      return { title: "  Background Task Title  " };
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();

  const versionBefore = getSessionListVersion();
  fake.emit({ type: "agent_end", messages: [] });
  await flush();

  assert.equal(calls, 1);
  assert.equal(fake.getName(), "Background Task Title");
  assert.ok(getSessionListVersion() > versionBefore, "session list cache invalidated for sidebar refresh");
});

test("forwards session_info_changed to an attached stream listener once auto-title completes", async (t) => {
  const fake = createFakeInner();
  const received = [];
  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: async () => ({ title: "Live Session Title" }),
  });
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.onEvent((event) => received.push(event));

  fake.emit({ type: "agent_end", messages: [] });
  await flush();

  assert.deepEqual(
    received.filter((event) => event.type === "session_info_changed"),
    [{ type: "session_info_changed", name: "Live Session Title" }],
  );
});

test("skips auto-naming when the session is already named", async (t) => {
  const fake = createFakeInner({ initialName: "User Chosen Name" });
  let calls = 0;
  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: async () => {
      calls += 1;
      return { title: "Should Not Run" };
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();

  fake.emit({ type: "agent_end", messages: [] });
  await flush();

  assert.equal(calls, 0);
  assert.equal(fake.getName(), "User Chosen Name");
});

test("deduplicates concurrent agent_end events while auto-naming is in flight", async (t) => {
  const fake = createFakeInner();
  let calls = 0;
  let resolveTitle;
  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: () => {
      calls += 1;
      return new Promise((resolve) => { resolveTitle = resolve; });
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();

  fake.emit({ type: "agent_end", messages: [] });
  fake.emit({ type: "agent_end", messages: [] });
  assert.equal(calls, 1);

  resolveTitle({ title: "Single Generation" });
  await flush();

  assert.equal(fake.getName(), "Single Generation");
});

test("does not overwrite a manual rename made while auto-naming is in flight", async (t) => {
  const fake = createFakeInner();
  let resolveTitle;
  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: () => new Promise((resolve) => { resolveTitle = resolve; }),
  });
  t.after(() => wrapper.destroy());
  wrapper.start();

  fake.emit({ type: "agent_end", messages: [] });
  fake.inner.setSessionName("Manual Title");
  resolveTitle({ title: "Stale Auto Title" });
  await flush();

  assert.equal(fake.getName(), "Manual Title");
});

test("ignores auto-title completion if the wrapper was destroyed in flight", async (t) => {
  const fake = createFakeInner();
  let resolveTitle;
  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: () => new Promise((resolve) => { resolveTitle = resolve; }),
  });
  wrapper.start();

  fake.emit({ type: "agent_end", messages: [] });
  wrapper.destroy();
  resolveTitle({ title: "Late Title" });
  await flush();

  assert.equal(fake.getName(), undefined);
});

test("recovers after a failed generation so a subsequent agent_end retries", async (t) => {
  const fake = createFakeInner();
  let attempt = 0;
  const originalWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = originalWarn; });

  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("transient failure");
      return { title: "Recovered Title" };
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();

  fake.emit({ type: "agent_end", messages: [] });
  await flush();
  assert.equal(fake.getName(), undefined);

  fake.emit({ type: "agent_end", messages: [] });
  await flush();
  assert.equal(attempt, 2);
  assert.equal(fake.getName(), "Recovered Title");
});

test("does not auto-name on agent_settled alone or when autoName is disabled", async (t) => {
  const fake = createFakeInner();
  let calls = 0;
  const wrapper = new AgentSessionWrapper(fake.inner, {
    autoName: async () => {
      calls += 1;
      return { title: "Unexpected" };
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();

  fake.emit({ type: "agent_settled", aborted: false });
  await flush();
  assert.equal(calls, 0);

  const subagentFake = createFakeInner({ sessionId: "subagent-1" });
  const subagentWrapper = new AgentSessionWrapper(subagentFake.inner);
  t.after(() => subagentWrapper.destroy());
  subagentWrapper.start();

  subagentFake.emit({ type: "agent_end", messages: [] });
  await flush();
  assert.equal(subagentFake.getName(), undefined);
});

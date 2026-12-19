import { existsSync } from "fs";
import { randomUUID } from "crypto";
import { readFile } from "fs/promises";
import { tmpdir } from "node:os";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { allowFileRoot } from "@/lib/file-access";
import {
  evictStaleRpcSession,
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRpcSession,
  getRunningRpcSessionIds,
  setRpcSessionTools,
  startRpcSession,
  type AgentSessionWrapper,
} from "@/lib/rpc-manager";
import { getSessionIdsWithUnsettledSubagentRuns, hasUnsettledSubagentRun } from "@/lib/subagent-runtime";
import { getSessionUiStateRevision } from "@/lib/session-ui-state";
import { getSessionListVersion, invalidateSessionListCache, resolveSessionPath } from "@/lib/session-reader";
import { EXTENSION_REPORTED_CODE } from "@/lib/wire-codes";
import { cwdMissingBody, missingCwdFromBody } from "@/lib/missing-cwd";
import { errorMessage, httpErrorStatus, refusal } from "@/lib/errors";
import { isThinkingLevel } from "@/lib/thinking-levels";
import {
  MAX_INLINE_BASH_OUTPUT_BYTES,
  openRegularFileNoFollow,
  readUtf8FileWithinLimit,
  resolveBashOutputPath,
} from "@/lib/bash-output";
import { isBashOutputPathReferencedBySession } from "@/lib/session-file-references";

function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (isThinkingLevel(value)) return value;
  throw refusal(`Invalid thinking level: ${String(value)}`, 400);
}

export type AgentNewInput = {
  cwd: string;
  type?: string;
  provider?: string;
  modelId?: string;
  toolNames?: string[];
  thinkingLevel?: unknown;
  [key: string]: unknown;
};

export type IpcFailure = {
  ok: false;
  error: string;
  code?: string;
  accepted?: boolean;
  notFound?: boolean;
  status?: number;
  reason?: string;
  cwd?: string;
};
export type IpcSuccess<T> = { ok: true; data: T };
export type IpcResult<T> = IpcSuccess<T> | IpcFailure;

/** Port of app/api/agent/new (POST). */
export async function agentNew(body: AgentNewInput): Promise<IpcResult<{
  sessionId: string;
  data: unknown;
  model: { provider: string; modelId: string } | null;
  thinkingLevel?: string;
}>> {
  const commandType = typeof body.type === "string" ? body.type : undefined;
  const { cwd, ...command } = body;

  if (!cwd || typeof cwd !== "string") {
    return {
      ok: false,
      error: "cwd is required",
      status: 400,
      ...(commandType === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
    };
  }
  if (!existsSync(cwd)) {
    return {
      ok: false,
      ...cwdMissingBody(cwd),
      status: 400,
      ...(commandType === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
    };
  }

  let promptAccepted = false;
  try {
    const { provider, modelId, toolNames, thinkingLevel, ...promptCommand } = command as {
      provider?: string; modelId?: string; toolNames?: string[]; thinkingLevel?: unknown; type?: string; [key: string]: unknown;
    };
    if ((provider && !modelId) || (!provider && modelId)) {
      throw refusal("provider and modelId must be provided together", 400);
    }
    const explicitThinkingLevel = parseThinkingLevel(thinkingLevel);

    const tempKey = `__new__${randomUUID()}`;
    const { session, realSessionId } = await startRpcSession(tempKey, "", cwd, {
      ...(toolNames ? { toolNames } : {}),
      ...(provider && modelId ? { initialModel: { provider, modelId } } : {}),
      ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
    });

    // Keep the files-route allowed-roots cache in sync so the new cwd is
    // immediately readable (parity with the retired route).
    allowFileRoot(cwd);
    invalidateSessionListCache();

    const state = await session.send({ type: "get_state" }) as {
      model?: { id: string; provider: string };
      thinkingLevel?: string;
    };

    if (promptCommand.type === "ensure_session") {
      return {
        ok: true,
        data: {
          sessionId: realSessionId,
          data: null,
          model: state.model ? { provider: state.model.provider, modelId: state.model.id } : null,
          thinkingLevel: state.thinkingLevel,
        },
      };
    }

    const result = await session.send(promptCommand);
    promptAccepted = promptCommand.type === "prompt";

    return {
      ok: true,
      data: {
        sessionId: realSessionId,
        data: result,
        model: state.model ? { provider: state.model.provider, modelId: state.model.id } : null,
        thinkingLevel: state.thinkingLevel,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
      status: httpErrorStatus(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    };
  }
}

/** Port of app/api/agent/[id] (POST) — command dispatch. */
export async function agentCommand(
  sessionId: string,
  command: Record<string, unknown>,
): Promise<IpcResult<unknown>> {
  const commandType = typeof command.type === "string" ? command.type : undefined;
  let promptAccepted = false;

  try {
    const requestedToolNames = command.toolNames;
    if (
      requestedToolNames !== undefined
      && (!Array.isArray(requestedToolNames) || requestedToolNames.some((name) => typeof name !== "string"))
    ) {
      throw refusal("toolNames must be an array of strings", 400);
    }
    const toolNames = requestedToolNames as string[] | undefined;

    // A command that writes hangs its entry off the wrapper's leaf, so a wrapper the file has
    // moved past (the pi CLI appended to this session and quit) must go first: it would orphan
    // what the CLI wrote since, and the page would regress to the point it last wrote (#2075).
    evictStaleRpcSession(sessionId, commandType ?? "");

    const existing = getRpcSession(sessionId);

    // set_tools goes through setRpcSessionTools instead of the wrapper switch:
    // crossing the chat-only boundary recreates the session (upstream a5738cf
    // intercepts the same command before the live fast path).
    if (commandType === "set_tools") {
      const filePath = existing?.sessionFile || await resolveSessionPath(sessionId) || undefined;
      if (!existing?.isAlive() && !filePath) {
        return {
          ok: false,
          error: "Session not found",
          notFound: true,
          status: 404,
        };
      }
      const changed = await setRpcSessionTools(sessionId, filePath, toolNames);
      return { ok: true, data: { sessionId: changed.sessionId, recreated: changed.recreated } };
    }

    if (existing?.isAlive()) {
      const result = await existing.send(command);
      promptAccepted = commandType === "prompt";
      return { ok: true, data: result };
    }

    const filePath = await resolveSessionPath(sessionId);
    if (!filePath) {
      return {
        ok: false,
        error: "Session not found",
        notFound: true,
        status: 404,
        ...(commandType === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
      };
    }

    const { session } = await startRpcSession(sessionId, filePath, undefined, {
      ...(toolNames !== undefined ? { toolNames } : {}),
    });
    const result = await session.send(command);
    promptAccepted = commandType === "prompt";
    return { ok: true, data: result };
  } catch (error) {
    const missingCwd = missingCwdFromBody(error);
    const status = httpErrorStatus(error);
    return {
      ok: false,
      error: errorMessage(error),
      status,
      ...(status === 404 ? { notFound: true } : {}),
      ...(missingCwd ? cwdMissingBody(missingCwd) : {}),
      ...((error as { code?: unknown } | null)?.code === EXTENSION_REPORTED_CODE ? { code: EXTENSION_REPORTED_CODE } : {}),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    };
  }
}

/** Port of app/api/agent/[id] (GET) — running + state snapshot. */
export async function agentState(sessionId: string): Promise<{ running: boolean; state?: unknown; error?: string; status?: number }> {
  try {
    const session: AgentSessionWrapper | undefined = getRpcSession(sessionId);
    if (!session || !session.isAlive()) {
      // Parity with the route: a known-but-idle file reports running:false only
      // after resolving; unknown sessions also report running:false.
      return { running: false };
    }
    const state = await session.send({ type: "get_state" });
    return { running: true, state };
  } catch (error) {
    return { running: false, error: errorMessage(error), status: httpErrorStatus(error) };
  }
}

/** Port of app/api/agent/[id]/lease (POST) — renew selected-session leases.
 *  The reply says what is under way (v0.13.0 liveness refactor): a hidden
 *  window lets go of an idle stream and reopens it when this reports activity
 *  (#1283). Never starts a wrapper. */
export function agentLease(sessionId: string): { running: boolean; awaitingInput: boolean; subagentsActive: boolean } {
  const session = getRpcSession(sessionId);
  const alive = Boolean(session?.isAlive());
  // A wrapper built before a reload lacks the method; its own timer still runs.
  if (alive && typeof session!.renewIdleTimer === "function") session!.renewIdleTimer();
  return {
    // A run, a queued prompt, a `!` command or a compaction (isRunning()).
    running: alive && session!.isRunning(),
    // An extension dialog waiting for an answer.
    awaitingInput: alive && session!.isAwaitingInput(),
    // A subagent under this session, at any depth, whose end starts a turn here.
    subagentsActive: hasUnsettledSubagentRun(sessionId),
  };
}

/** Port of app/api/agent/running (GET). */
export function agentRunningIds(): {
  sessionListVersion: number;
  runningSessionIds: string[];
  awaitingInputSessionIds: string[];
  completionNotificationSuppressedSessionIds: string[];
  subagentsActiveSessionIds: string[];
  sessionUiStateRevision: number | null;
  serverNow: number;
} {
  return {
    sessionListVersion: getSessionListVersion(),
    runningSessionIds: getRunningRpcSessionIds(),
    awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
    completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
    subagentsActiveSessionIds: getSessionIdsWithUnsettledSubagentRuns(),
    // sessionUiStateRevision (null when unreadable) tells the sidebar its pins and
    // archive changed elsewhere; it costs one stat while the file is unchanged.
    sessionUiStateRevision: getSessionUiStateRevision(),
    // This process's clock, which stamps reads (`readAt`); the renderer dates
    // its unread markers on it (lib/unread-markers.ts), never on its own.
    serverNow: Date.now(),
  };
}

/** Port of app/api/agent/[id]/bash-output (GET, inline variant). */
export async function agentBashOutput(
  sessionId: string,
  path: string,
): Promise<IpcResult<{ output: string }>> {
  const resolved = resolveBashOutputPath(path, tmpdir());
  if (!resolved) {
    return { ok: false, error: "invalid path" };
  }
  if (!await isBashOutputPathReferencedBySession(resolved, sessionId)) {
    return { ok: false, error: "forbidden" };
  }
  try {
    const result = await readUtf8FileWithinLimit(resolved);
    if (result.tooLarge) {
      return {
        ok: false,
        error: `Full output is too large to display (limit ${MAX_INLINE_BASH_OUTPUT_BYTES} bytes)`,
      };
    }
    return { ok: true, data: { output: result.content } };
  } catch {
    return { ok: false, error: "full output unavailable" };
  }
}

/** Download variant — returns full content for the renderer to save as a blob. */
export async function agentBashOutputDownload(
  sessionId: string,
  path: string,
): Promise<IpcResult<{ output: string }>> {
  const resolved = resolveBashOutputPath(path, tmpdir());
  if (!resolved) return { ok: false, error: "invalid path" };
  if (!await isBashOutputPathReferencedBySession(resolved, sessionId)) {
    return { ok: false, error: "forbidden" };
  }
  try {
    const { handle } = await openRegularFileNoFollow(resolved);
    try {
      const { read } = await import("node:fs");
      const content = await new Promise<string>((resolve, reject) => {
        let text = "";
        const stream = handle.createReadStream({ encoding: "utf8" });
        stream.on("data", (chunk: string) => { text += chunk; });
        stream.on("end", () => resolve(text));
        stream.on("error", reject);
      });
      void read;
      return { ok: true, data: { output: content } };
    } finally {
      await handle.close();
    }
  } catch {
    return { ok: false, error: "full output unavailable" };
  }
}

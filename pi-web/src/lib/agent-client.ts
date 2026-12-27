// Client-side helper for the agent:command dispatch channel.
//
// Main returns one of:
//   { ok: true, data: <result> }
//   { ok: false, error, code?, accepted?, notFound? }
//
// Same call sites as the retired fetch helper; AgentCommandError keeps the
// code/accepted semantics prompt rejection handling depends on.

import { missingCwdFromBody } from "./missing-cwd";
import { bridge } from "./pi-ipc";

const SIGNED_OUT_CODE = "signed_out";

export class AgentCommandError extends Error {
  public readonly notFound: boolean;
  public readonly status?: number;
  constructor(
    message: string,
    notFoundOrStatus: boolean | number = false,
    public readonly code?: string,
    public readonly accepted?: boolean,
    /** The session's folder, when the refusal is that it no longer exists (#1422). */
    public readonly missingCwd?: string,
  ) {
    super(message);
    this.name = "AgentCommandError";
    if (typeof notFoundOrStatus === "number") {
      this.status = notFoundOrStatus;
      this.notFound = notFoundOrStatus === 404;
    } else {
      this.notFound = notFoundOrStatus;
    }
  }
}

/**
 * A command refused for an extension's error that pi's runner already reported as an
 * `extension_error` event (a `user_bash` handler that threw): the page shows that event's
 * notice, so the refusal adds none.
 */
export { EXTENSION_REPORTED_CODE } from "./wire-codes";

export function isPromptRejectedError(error: unknown): error is AgentCommandError {
  return error instanceof AgentCommandError
    && ((error.code === "prompt_rejected" && error.accepted === false)
      // Pi Web's own sign-in refusal answers before any route runs.
      || (error.status === 401 && error.code === SIGNED_OUT_CODE));
}

/**
 * GET /api/agent/[id] without the system prompt, for status reads: the usage read after each
 * reply and on every stream connect, the settle and reconcile polls. None of them shows the
 * prompt, and it is nearly all of the reply (context files, skills, tool notes: hundreds of KB
 * in a large project), fetched again after every model call (#1302).
 */
export function agentStatusUrl(sessionId: string): string {
  return `/api/agent/${encodeURIComponent(sessionId)}?systemPrompt=0`;
}

export async function sendAgentCommand<T = unknown>(
  sessionId: string,
  command: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  void options;
  const result = await bridge().agentCommand(sessionId, command);
  if (!result.ok) {
    throw new AgentCommandError(
      result.error,
      typeof result.status === "number" ? result.status : Boolean(result.notFound),
      result.code,
      result.accepted,
      missingCwdFromBody(result) ?? undefined,
    );
  }
  return result.data as T;
}

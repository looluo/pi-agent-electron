import { existsSync, statSync } from "fs";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { errorMessage, httpErrorStatus } from "@/lib/errors";
import { computeSessionRevision } from "@/lib/session-revision";
import { toSummaryTree } from "@/lib/project-tree";
import {
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRpcSession,
  getRpcSessionInfos,
  getRunningRpcSessionIds,
  startRpcSession,
  withSubagentDisplayStatus,
} from "@/lib/rpc-manager";
import {
  branchHolds,
  buildSessionContext,
  getSessionListVersion,
  invalidateSessionListCache,
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
  attachSessionProjectInfo,
  resolveSessionIdByPath,
  openSessionManager,
  resolveSessionPath,
} from "@/lib/session-reader";
import { readEntryLabels } from "@/lib/entry-labels";
import { isBlankUserMessage } from "@/lib/message-display";
import { readSessionEntryById } from "@/lib/session-entry-read";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";
import { deleteSessions, MAX_SESSION_DELETE_IDS } from "@/lib/session-delete";
import { SESSION_ID_PATTERN } from "@/lib/session-ui-state-shared";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "@/lib/tool-result-images";
import { projectTreeForResponse } from "@/lib/project-tree";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { searchSessionContents } from "@/lib/session-search";
import { computeSessionStats } from "@/lib/session-stats";
import { readSideRelation, sideOwnEntries } from "@/lib/side-session";
import { generateSessionTitle } from "@/lib/session-title";
import { readSubagentRun, readSubagentSessionResources } from "@/lib/subagents";
import { readSessionToolSelection } from "@/lib/session-tool-selection";

/** Route-era error semantics: handlers resolve { error } instead of rejecting. */
async function guarded<T extends object>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Port of app/api/sessions (GET) — list + running snapshot. */
export async function sessionsList(force: boolean, summary = false) {
  return guarded(async () => {
    // Summary listings serve header/stat metadata so the sidebar can paint
    // without waiting for every session transcript to be parsed (#928).
    const persistedSessionsPromise = summary
      ? listSessionSummaries()
      : listAllSessions({ force });
    // Capture before awaiting: mutations during the scan still require a later refresh.
    const sessionListVersion = getSessionListVersion();
    const [persistedSessions, runtimeSessions] = await Promise.all([
      persistedSessionsPromise,
      attachSessionProjectInfo(getRpcSessionInfos()),
    ]);
    return {
      sessions: withSubagentDisplayStatus(mergeSessionLists(persistedSessions, runtimeSessions)),
      sessionListVersion,
      runningSessionIds: getRunningRpcSessionIds(),
      awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
      completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
    };
  });
}

/** Port of app/api/sessions/search (GET) — literal content search over the
 *  sidebar's session catalog. The renderer's AbortSignal cannot cross IPC;
 *  searchSessionContents enforces its own time budget, and stale responses
 *  are dropped client-side via the request id. */
export async function sessionsSearch(query: string) {
  const trimmed = (query ?? "").trim();
  if (trimmed.length > 200) {
    return { status: 400 as const, body: { error: "Search query exceeds 200 characters" } };
  }
  try {
    const sessions = trimmed ? await listAllSessions() : [];
    // Side chats stay in the search: lib/session-search.ts only reads what follows
    // their boundary message, so inherited history is not duplicated from the parent.
    return { status: 200 as const, body: await searchSessionContents(sessions, trimmed) };
  } catch (error) {
    return { status: 500 as const, body: { error: String(error) } };
  }
}

/** Port of app/api/sessions/[id] (GET) — full session payload for the viewer. */
export async function sessionsGet(
  id: string,
  options: { deferThinking?: boolean; deferMedia?: boolean; deferUploads?: boolean; tail?: number; force?: boolean; tree?: "summary" } = {},
) {
  return guarded(async () => {
  const rpc = getRpcSession(id);
  // A live wrapper only reflects the appends this app itself made. When another
  // pi process (the TUI) writes the same session file, the in-memory index
  // stays stale. Only probe on force (session mount / page refresh): two
  // processes writing one JSONL is unsupported, so post-turn reads must not
  // scan disk. Eviction is idle-only; mid-run the wrapper owns the write path
  // (upstream #796).
  let liveWrapper = rpc?.isAlive() ? rpc : undefined;
  let wrapperRebuilt = false;
  if (options.force && liveWrapper?.evictIfDiskAhead()) {
    wrapperRebuilt = true;
    liveWrapper = undefined;
  }
  const liveRpc = liveWrapper;
  const resolvedPath = liveRpc ? null : await resolveSessionPath(id);
  if (!liveRpc && !resolvedPath) {
    return { notFound: true as const };
  }

  const sm = liveRpc?.inner.sessionManager ?? openSessionManager(resolvedPath!);
  const filePath = liveRpc?.sessionFile || sm.getSessionFile() || resolvedPath || "";
  const entries = sm.getEntries();
  const leafId = sm.getLeafId();
  // Opaque freshness token for the session view cache. Derived from the
  // disk fingerprint and the actual read source; null tells the client the
  // snapshot is unstable and must not be cached as fresh.
  const latestEntry = entries[entries.length - 1] as { id?: string } | undefined;
  const summaryTree = options.tree === "summary";
  const tree = summaryTree ? toSummaryTree(projectTreeForResponse(sm.getTree())) : projectTreeForResponse(sm.getTree());
  // Beside the tree, not in it: the projection folds an entry into its chain, and the summary keeps no labels.
  const labels = readEntryLabels(entries, (entryId) => sm.getLabel(entryId));
  const rawTail = Number(options.tail);
  const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
  // pi's notices.* (#1265): cache, cost and provider notices on the messages they follow.
  const transcriptNotices = readSessionTranscriptNotices({
    entries: entries,
    cwd: sm.getHeader()?.cwd ?? "",
    leafId,
    models: liveRpc?.inner.modelRuntime,
  });
  const context = attachTranscriptNotices(buildSessionContext(entries, leafId, {
    deferThinking: options.deferThinking,
    deferToolResultImages: options.deferMedia,
    deferUploads: options.deferUploads,
    tail,
    sessionId: id,
  }), transcriptNotices);
  const snapshotRevision = computeSessionRevision({
    filePath,
    // The notices switch changes the messages without touching the file.
    sourceId: `${liveRpc ? `runtime:${String(liveRpc.inner.sessionId)}` : "disk"}${transcriptNotices ? "+notices" : ""}`,
    entryCount: entries.length,
    latestEntryId: typeof latestEntry?.id === "string" ? latestEntry.id : null,
    leafId: leafId ?? null,
  });
  const ownEntries = sideOwnEntries(entries);
  const totalActiveMs = computeSessionTotalActiveMs(ownEntries);
  // Cumulative usage over ALL entries, including history compacted away —
  // the same aggregation the SDK's getSessionStats() uses. Lets the client
  // keep monotonic token/cost counters across compaction and page reloads.
  const stats = computeSessionStats(ownEntries);
  const sessionName = sm.getSessionName();
  const firstUserEntry = entries.find((entry) => entry.type === "message" && entry.message.role === "user" && !isBlankUserMessage(entry.message));
  const firstUserMessage = firstUserEntry?.type === "message" ? firstUserEntry.message : undefined;

  const header = sm.getHeader();
  let modified = header?.timestamp ?? new Date().toISOString();
  try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
  const parentSessionId = header?.parentSession
    ? await resolveSessionIdByPath(header.parentSession)
    : undefined;
  const subagent = header
    ? readSubagentRun(entries, header.id, filePath)
    : null;
  const side = !subagent && header ? readSideRelation(entries) : null;
  const toolNames = readSubagentSessionResources(entries)?.tools
    ?? readSessionToolSelection(entries);
  const info = header ? (await attachSessionProjectInfo([{
    path: filePath,
    id: header.id,
    cwd: header.cwd ?? "",
    name: sessionName,
    created: header.timestamp,
    modified,
    messageCount: stats.totalMessages,
    firstMessage: firstUserMessage
      ? (() => {
          const c = (firstUserMessage as { content: unknown }).content;
          return typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
        })()
      : "(no messages)",
    parentSessionId,
    ...(subagent
      ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: liveRpc?.isRunning() ? "running" as const : subagent.status } }
      : side
        ? { relation: { kind: "side" as const, ...side } }
        : header?.parentSession
          ? { relation: { kind: "fork" as const, ...(parentSessionId ? { originSessionId: parentSessionId } : {}) } }
          : {}),
    transient: !filePath || !existsSync(filePath),
  }]))[0] : null;

    return {
      sessionId: id,
      ...(wrapperRebuilt ? { wrapperRebuilt: true as const } : {}),
      ...(summaryTree ? { treeFormat: "summary" as const } : {}),
      snapshotRevision,
      filePath,
      info,
      leafId,
      tree,
      context,
      stats,
      totalActiveMs,
      ...(labels ? { labels } : {}),
      // Persisted tool selection (chat-only sessions, upstream a5738cf):
      // top-level — SessionData.toolNames, not part of info.
      ...(toolNames !== undefined ? { toolNames } : {}),
    };
  });
}

/** Port of app/api/sessions/[id]/context (GET). */
export async function sessionsContext(
  id: string,
  options: { leafId?: string; deferThinking?: boolean; deferMedia?: boolean; deferUploads?: boolean; tail?: number; before?: string; through?: string } = {},
) {
  const rpc = getRpcSession(id);
  const liveRpc = rpc?.isAlive() ? rpc : undefined;
  const filePath = liveRpc ? null : await resolveSessionPath(id);
  if (!liveRpc && !filePath) return { notFound: true as const };

  // `tail` caps the ancestor chain returned (default 50); `before` rewinds the
  // walk start to an older entry so the client can page upward without
  // re-fetching the whole active branch.
  const rawTail = Number(options.tail);
  const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
  const before = options.before ?? undefined;
  // `through` (a search hit) extends the page down to that entry, however far.
  const through = options.through ?? undefined;

  const sm = liveRpc?.inner.sessionManager ?? openSessionManager(filePath!);
  const entries = sm.getEntries();
  // Without a leaf, pi's own, as the full read walks from: the reply names it.
  const branchLeafId = options.leafId ?? sm.getLeafId();
  // A hit on another branch: no page, rather than the whole branch searched for it.
  if (through && !branchHolds(entries, before ?? branchLeafId, through)) {
    return { context: null, tail, before: before ?? null, leafId: branchLeafId };
  }
  const transcriptNotices = readSessionTranscriptNotices({
    entries: entries,
    cwd: sm.getHeader()?.cwd ?? "",
    leafId: branchLeafId,
    models: liveRpc?.inner.modelRuntime,
  });
  // `before` is the oldest entry already on the client; fetch its ancestors
  // only (excludeLeaf) so prepending the page does not duplicate `before`.
  const context = attachTranscriptNotices(buildSessionContext(entries, before ?? branchLeafId, {
    deferThinking: options.deferThinking,
    deferToolResultImages: options.deferMedia,
    deferUploads: options.deferUploads,
    tail,
    excludeLeaf: Boolean(before),
    through,
    sessionId: id,
  }), transcriptNotices);
  return { context, tail, before: before ?? null, leafId: branchLeafId };
}

/** Port of app/api/sessions/[id] (PATCH) — rename. */
export async function sessionsRename(id: string, name: string) {
  if (typeof name !== "string") throw new Error("name is required");
  const filePath = await resolveSessionPath(id);
  if (!filePath) return { notFound: true as const };
  const sm = SessionManager.open(filePath);
  sm.appendSessionInfo(name.trim());
  invalidateSessionListCache();
  return { ok: true as const };
}

/** Port of app/api/sessions/[id] (DELETE) — the session and the subagent
 *  sessions below it, delegated to lib/session-delete.ts exactly as the route
 *  delegates (atomic child re-parenting, stale-catalogue scan included). */
export async function sessionsDelete(id: string) {
  const { missing } = await deleteSessions([id]);
  if (missing.length > 0) return { notFound: true as const };
  return { ok: true as const };
}

/** Port of app/api/sessions/delete (POST) — a project group's "Delete all
 *  sessions": the ids the sidebar showed in its confirmation, each with the
 *  subagent sessions below it, in one pass over the catalogue
 *  (lib/session-delete.ts). A session that started running since is kept and
 *  reported, never stopped; an id already gone is reported too. */
export async function sessionsDeleteBatch(ids: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!Array.isArray(ids) || ids.length === 0) {
    return { status: 400, body: { error: "ids must be a non-empty array" } };
  }
  if (ids.length > MAX_SESSION_DELETE_IDS) {
    return { status: 400, body: { error: `ids may hold at most ${MAX_SESSION_DELETE_IDS} session ids` } };
  }
  if (!ids.every((id) => typeof id === "string" && SESSION_ID_PATTERN.test(id))) {
    return { status: 400, body: { error: "ids must be session ids" } };
  }
  try {
    const result = await deleteSessions(ids as string[], { keepRunning: true });
    return { status: 200, body: result as unknown as Record<string, unknown> };
  } catch (error) {
    return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/** Port of app/api/sessions/[id]/auto-name (POST). `skipIfNamed` powers the
 *  automatic post-run naming (pi-web PR #45 port): an unnamed session is
 *  titled through the same generation path as the manual button, while a
 *  session the user (or an earlier auto run) already named is left untouched. */
export async function sessionsAutoName(id: string, options: { skipIfNamed?: boolean } = {}) {
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return { notFound: true as const };

    const existing = getRpcSession(id);
    if (options.skipIfNamed) {
      const currentName = existing?.isAlive()
        ? existing.inner.sessionManager.getSessionName()
        : SessionManager.open(filePath).getSessionName();
      if (currentName) return { skipped: true as const, title: currentName };
    }

    const { session } = existing?.isAlive()
      ? { session: existing }
      : await startRpcSession(id, filePath, undefined);

    await session.waitUntilReady?.();
    const result = await generateSessionTitle(session.inner as unknown as AgentSession);

    if (!session.isAlive()) {
      return { conflict: true as const, error: "The session was closed while its title was being generated. Please try again." };
    }

    if (options.skipIfNamed) {
      const latestName = session.inner.sessionManager.getSessionName();
      if (latestName) return { skipped: true as const, title: latestName };
    }

    session.inner.setSessionName(result.title);
    invalidateSessionListCache();
    return { title: result.title, usage: result.usage ?? null };
  } catch (error) {
    return { error: errorMessage(error), status: httpErrorStatus(error) };
  }
}

/** Port of app/api/sessions/[id]/entries/[entryId]/thinking (GET). */
export async function sessionsThinking(id: string, entryId: string, blockIndex: number) {
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) {
    return { badRequest: true as const, error: "Valid blockIndex is required" };
  }
  const read = await readSessionEntryById(id, entryId);
  if (!read) return { notFound: true as const };

  const { entry } = read;
  if (!entry || entry.type !== "message" || entry.message.role !== "assistant") {
    return { notFound: true as const };
  }

  const block = entry.message.content[blockIndex];
  if (!block || block.type !== "thinking") {
    return { notFound: true as const };
  }

  return { thinking: block.thinking };
}

/** Port of app/api/sessions/[id]/entries/[entryId]/{tool-result-image,user-image} (GET) —
 *  serves a historical tool-result or user-uploaded image on demand (lazy pifile:// URLs). */
export async function sessionHistoryImage(
  id: string,
  entryId: string,
  blockIndex: number,
  role: "user" | "toolResult",
): Promise<{ bytes: Uint8Array; mime: string } | { error: string; status: number }> {
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) {
    return { error: "Valid blockIndex is required", status: 400 };
  }

  const read = await readSessionEntryById(id, entryId);
  if (!read) return { error: "Session not found", status: 404 };

  const { entry } = read;
  if (!entry || entry.type !== "message" || entry.message.role !== role || !Array.isArray(entry.message.content)) {
    return { error: "Message not found", status: 404 };
  }

  const image = readBase64Image(entry.message.content[blockIndex]);
  if (!image) return { error: "Message image not found", status: 404 };
  if (!TOOL_RESULT_IMAGE_MIMES.has(image.mime)) {
    return { error: "Unsupported image type", status: 415 };
  }

  const bytes = decodeBoundedBase64(image.data);
  if (!bytes) return { error: "Invalid or oversized image data", status: 413 };

  return { bytes, mime: image.mime };
}

export function sessionToolResultImage(
  id: string,
  entryId: string,
  blockIndex: number,
): Promise<{ bytes: Uint8Array; mime: string } | { error: string; status: number }> {
  return sessionHistoryImage(id, entryId, blockIndex, "toolResult");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBase64Image(block: unknown): { data: string; mime: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  if (typeof block.data === "string" && typeof block.mimeType === "string") {
    return { data: block.data, mime: block.mimeType };
  }

  if (
    isRecord(block.source) &&
    block.source.type === "base64" &&
    typeof block.source.data === "string" &&
    typeof block.source.media_type === "string"
  ) {
    return { data: block.source.data, mime: block.source.media_type };
  }

  return null;
}

function decodeBoundedBase64(data: string): Uint8Array | null {
  // Reject malformed and obviously oversized payloads before allocating.
  if (
    data.length === 0 ||
    data.length > Math.ceil(MAX_TOOL_RESULT_IMAGE_BYTES * 4 / 3) + 4 ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
  ) {
    return null;
  }

  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0 || bytes.length > MAX_TOOL_RESULT_IMAGE_BYTES) return null;
  return new Uint8Array(bytes);
}

import { getLiveRpcSession } from "@/lib/rpc-manager";
import {
  isWebCardToolName,
  readWebCardModule,
  recalledWebCards,
  type WebCard,
  type WebCardModuleRef,
} from "@/lib/web-plugins";

/**
 * Port of app/api/web-plugins (GET): web-plugin card listing and module reads
 * (ADR 0008). Never starts a session, and only reads a module file that a
 * loaded extension registered inside its tool's or command's own folder.
 */

function sessionCards(sessionId: string | null, cwd: string | null): Map<string, WebCard> {
  const live = sessionId ? getLiveRpcSession(sessionId) : undefined;
  if (live) return live.ui.getWebCards();
  return cwd ? recalledWebCards(cwd) : new Map();
}

export async function webPluginsList(
  sessionId: string | null,
  cwd: string | null,
): Promise<{ status: number; body: { cards: string[] } | { error: string } }> {
  const cards = sessionCards(sessionId, cwd);
  return { status: 200, body: { cards: Array.from(cards.keys()).sort() } };
}

function moduleResult(
  card: WebCardModuleRef,
): { status: number; body: { code: string; version: string } | { error: string } } {
  const loaded = readWebCardModule(card);
  if (!loaded.ok) return { status: loaded.status, body: { error: loaded.error } };
  return { status: 200, body: { code: loaded.code, version: loaded.version } };
}

export async function webPluginsModule(params: {
  sessionId?: string | null;
  cwd?: string | null;
  tool?: string | null;
  request?: string | null;
}): Promise<{ status: number; body: { code: string; version: string } | { error: string } }> {
  const sessionId = params.sessionId ?? null;
  const cwd = params.cwd ?? null;
  const requestId = params.request ?? null;

  if (requestId !== null) {
    const live = sessionId ? getLiveRpcSession(sessionId) : undefined;
    const card = live?.ui.getCustomUiCardModule(requestId);
    if (!card) return { status: 404, body: { error: "No card for this request" } };
    return moduleResult(card);
  }

  const tool = params.tool ?? null;
  const cards = sessionCards(sessionId, cwd);
  const card = tool !== null && isWebCardToolName(tool) ? cards.get(tool) : undefined;
  if (!card) return { status: 404, body: { error: "No card for this tool" } };
  return moduleResult(card);
}

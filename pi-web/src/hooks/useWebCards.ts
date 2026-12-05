"use client";

import { useEffect, useState } from "react";
import { bridge } from "@/lib/pi-ipc";

const NO_CARDS: ReadonlySet<string> = new Set();

/**
 * The tool names with a web card in this session (ADR 0008, IPC port of `GET /api/web-plugins`). Asked
 * again when `revision` moves: the event stream reconnected, so the runtime may be new.
 */
export function useWebCards(sessionId: string | undefined, cwd: string | undefined, revision: number): ReadonlySet<string> {
  const [cards, setCards] = useState<{ key: string; names: ReadonlySet<string> } | null>(null);
  const key = sessionId && cwd ? `${sessionId}\u0000${cwd}` : null;
  useEffect(() => {
    if (!sessionId || !cwd) return;
    let active = true;
    const requestKey = `${sessionId}\u0000${cwd}`;
    bridge().webPluginsList(sessionId, cwd)
      .then((response) => {
        if (!active) return;
        const rawCards = response.status >= 200 && response.status < 300 && "cards" in response.body
          ? response.body.cards
          : [];
        const names = Array.isArray(rawCards) ? rawCards.filter((name): name is string => typeof name === "string") : [];
        setCards((previous) => previous?.key === requestKey
          && previous.names.size === names.length
          && names.every((name) => previous.names.has(name))
          ? previous
          : { key: requestKey, names: new Set(names) });
      })
      .catch(() => {});
    return () => { active = false; };
  }, [cwd, revision, sessionId]);
  return cards && cards.key === key ? cards.names : NO_CARDS;
}

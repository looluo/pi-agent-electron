import { APP_COMMANDS, resolveChord, type AppCommandId } from "./app-commands";

export interface KeyboardEventLike {
  key: string;
  code?: string | null;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}

interface ParsedChord {
  id: AppCommandId;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
  keyKind: "letter" | "digit" | "tab" | "other";
}

function parseResolvedChord(id: AppCommandId, resolved: string): ParsedChord {
  const tokens = resolved.split("+");
  const key = tokens[tokens.length - 1] ?? "";
  const mods = new Set(tokens.slice(0, -1));
  const keyKind = /^[a-z]$/.test(key)
    ? "letter"
    : /^[0-9]$/.test(key)
      ? "digit"
      : key === "tab"
        ? "tab"
        : "other";
  return {
    id,
    ctrl: mods.has("ctrl"),
    meta: mods.has("meta"),
    alt: mods.has("alt"),
    shift: mods.has("shift"),
    key,
    keyKind,
  };
}

function buildPlatformTable(mac: boolean): readonly ParsedChord[] {
  const entries: ParsedChord[] = [];
  for (const command of APP_COMMANDS) {
    for (const chord of command.chords) {
      entries.push(parseResolvedChord(command.id, resolveChord(chord, mac)));
    }
  }
  return entries;
}

const WINDOWS_CHORDS = buildPlatformTable(false);
const MAC_CHORDS = buildPlatformTable(true);

// A punctuation key by its physical code, so an IME that reports the key as Process or converts it to a
// full-width character does not hide the chord.
const PUNCTUATION_CODES: Readonly<Record<string, string>> = {
  Backquote: "`",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Minus: "-",
  Equal: "=",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
};

function codeLetter(code: string | null | undefined): string | null {
  if (!code) return null;
  const match = /^Key([A-Z])$/.exec(code);
  return match ? match[1].toLowerCase() : null;
}

function codeDigit(code: string | null | undefined): string | null {
  if (!code) return null;
  const match = /^Digit([0-9])$/.exec(code);
  return match ? match[1] : null;
}

function matchesChord(event: KeyboardEventLike, chord: ParsedChord): boolean {
  if (event.ctrlKey !== chord.ctrl || event.metaKey !== chord.meta || event.altKey !== chord.alt) {
    return false;
  }
  if (chord.keyKind === "letter") {
    if (event.shiftKey !== chord.shift) return false;
    const actual = event.code ? codeLetter(event.code) : event.key.toLowerCase();
    return actual === chord.key;
  }
  if (chord.keyKind === "digit") {
    if (event.shiftKey !== chord.shift) return false;
    const actual = event.code ? codeDigit(event.code) : event.key;
    return actual === chord.key;
  }
  if (chord.keyKind === "tab") {
    if (event.shiftKey !== chord.shift) return false;
    return event.key.toLowerCase() === "tab";
  }
  return (PUNCTUATION_CODES[event.code ?? ""] ?? event.key.toLowerCase()) === chord.key;
}

export function appCommandForKeyEvent(event: KeyboardEventLike, mac: boolean): AppCommandId | null {
  if (event.isComposing || event.repeat) return null;
  // keyCode 229 means an IME handled the key. Its physical code still names a punctuation key, so a Ctrl
  // chord on one survives; letters and Tab wait until the IME is done.
  const imeHandled = event.keyCode === 229;
  const table = mac ? MAC_CHORDS : WINDOWS_CHORDS;
  for (const chord of table) {
    if (imeHandled && chord.keyKind !== "other") continue;
    if (matchesChord(event, chord)) return chord.id;
  }
  return null;
}

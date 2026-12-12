import type { MessageKey } from "./i18n/types";

export type AppCommandId =
  | "app.session.new"
  | "app.sessions.search"
  | "app.sessions.next"
  | "app.sessions.previous"
  | "app.sidebar.toggle"
  | "app.panel.toggle"
  | "app.terminal.toggle"
  | "app.tab.close"
  | "app.model.select"
  | "app.settings.open"
  | "app.shortcuts.show";

export interface AppCommand {
  id: AppCommandId;
  /** Chords in pi's keybindings syntax. `mod` is Cmd on macOS and Ctrl elsewhere. */
  chords: readonly string[];
  /** i18n key of the command name, shown in the menu and in the shortcuts dialog. */
  label: MessageKey;
  menu: "file" | "help" | "none";
  /** Run even when focus is inside a terminal or custom-UI terminal key input. */
  overTerminal?: true;
}

export const APP_COMMANDS: readonly AppCommand[] = [
  { id: "app.session.new", chords: ["mod+n"], label: "desktop.command.newSession", menu: "file" },
  { id: "app.sessions.search", chords: ["mod+k"], label: "sidebar.toggleSessionSearch", menu: "none" },
  { id: "app.sessions.next", chords: ["ctrl+tab"], label: "desktop.command.nextSession", menu: "none", overTerminal: true },
  { id: "app.sessions.previous", chords: ["ctrl+shift+tab"], label: "desktop.command.previousSession", menu: "none", overTerminal: true },
  { id: "app.sidebar.toggle", chords: ["mod+b"], label: "desktop.command.toggleSidebar", menu: "none" },
  { id: "app.panel.toggle", chords: ["mod+shift+e"], label: "desktop.command.togglePanel", menu: "none" },
  { id: "app.terminal.toggle", chords: ["ctrl+`"], label: "desktop.command.toggleTerminal", menu: "none", overTerminal: true },
  { id: "app.tab.close", chords: ["mod+w"], label: "desktop.command.closeTab", menu: "file", overTerminal: true },
  { id: "app.model.select", chords: ["mod+shift+m"], label: "chat.selectModel", menu: "none" },
  { id: "app.settings.open", chords: ["mod+,"], label: "common.settings", menu: "file" },
  { id: "app.shortcuts.show", chords: ["mod+/"], label: "desktop.command.shortcuts", menu: "help" },
] as const;

function splitChord(chord: string): string[] {
  return chord.toLowerCase().split("+").filter(Boolean);
}

export function resolveChord(chord: string, mac: boolean): string {
  return splitChord(chord)
    .map((token) => (token === "mod" ? (mac ? "meta" : "ctrl") : token))
    .join("+");
}

const ACCELERATOR_TOKENS: Readonly<Record<string, string>> = {
  mod: "CmdOrCtrl",
  ctrl: "Ctrl",
  meta: "Cmd",
  cmd: "Cmd",
  shift: "Shift",
  alt: "Alt",
  tab: "Tab",
  enter: "Enter",
  escape: "Escape",
  esc: "Escape",
};

export function chordToAccelerator(chord: string): string {
  return splitChord(chord)
    .map((token) => {
      if (token in ACCELERATOR_TOKENS) return ACCELERATOR_TOKENS[token];
      if (/^[a-z]$/.test(token)) return token.toUpperCase();
      return token;
    })
    .join("+");
}

const WINDOWS_TOKENS: Readonly<Record<string, string>> = {
  ctrl: "Ctrl",
  meta: "Meta",
  shift: "Shift",
  alt: "Alt",
  tab: "Tab",
  enter: "Enter",
  escape: "Esc",
  esc: "Esc",
};

const MAC_TOKENS: Readonly<Record<string, string>> = {
  ctrl: "⌃",
  meta: "⌘",
  shift: "⇧",
  alt: "⌥",
  tab: "⇥",
  enter: "↩",
  escape: "Esc",
  esc: "Esc",
};

export function formatChord(chord: string, mac: boolean): string {
  const tokens = splitChord(resolveChord(chord, mac));
  const table = mac ? MAC_TOKENS : WINDOWS_TOKENS;
  const formatted = tokens.map((token) => {
    if (token in table) return table[token];
    if (/^[a-z]$/.test(token)) return token.toUpperCase();
    return token;
  });
  return mac ? formatted.join("") : formatted.join(" + ");
}

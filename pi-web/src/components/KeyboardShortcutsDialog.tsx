"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { isMacPlatform } from "@/hooks/useAppCommands";
import { useEnterSendMode } from "@/hooks/useEnterSendMode";
import { useI18n } from "@/hooks/useI18n";
import { APP_COMMANDS, formatChord } from "@/lib/app-commands";
import { focusModalPanel, listenForPanelEscape } from "@/lib/stacked-dialog";

interface Props {
  onClose: () => void;
}

interface ShortcutRow {
  key: string;
  label: string;
  chords: readonly string[];
}

export function KeyboardShortcutsDialog({ onClose }: Props) {
  const { t } = useI18n();
  const enterSendMode = useEnterSendMode();
  const mac = isMacPlatform();
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);

  useEffect(() => listenForPanelEscape(document, onClose), [onClose]);

  useLayoutEffect(() => focusModalPanel(document, dialogRef.current, {
    restoreTextEntry: !window.matchMedia?.("(pointer: coarse)").matches,
  }), []);

  const appRows: ShortcutRow[] = [
    ...APP_COMMANDS.map((cmd) => ({
      key: cmd.id,
      label: t(cmd.label),
      chords: cmd.chords,
    })),
    {
      key: "fixed.session.new.alt",
      label: t("desktop.shortcuts.newSessionAlt"),
      chords: ["ctrl+alt+n"],
    },
  ];

  const composerRows: ShortcutRow[] = [
    {
      key: "composer.send",
      label: t("chat.send"),
      chords: [enterSendMode === "ctrlEnter" ? "mod+enter" : "enter"],
    },
    {
      key: "composer.newline",
      label: t("desktop.shortcuts.newline"),
      chords: [enterSendMode === "ctrlEnter" ? "enter" : "shift+enter"],
    },
    {
      key: "composer.followup",
      label: t("desktop.shortcuts.queueFollowUp"),
      chords: ["alt+enter"],
    },
    {
      key: "composer.stop",
      label: t("chat.stopAgent"),
      chords: ["escape"],
    },
  ];

  const renderSection = (title: string, rows: readonly ShortcutRow[]) => (
    <section style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <h2
        style={{
          margin: 0,
          fontSize: 11,
          fontWeight: 600,
          letterSpacing: "0.04em",
          textTransform: "uppercase",
          color: "var(--text-dim)",
        }}
      >
        {title}
      </h2>
      <div
        role="list"
        style={{
          display: "flex",
          flexDirection: "column",
          border: "1px solid var(--border)",
          borderRadius: 6,
          overflow: "hidden",
        }}
      >
        {rows.map((row, index) => (
          <div
            key={row.key}
            role="listitem"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              padding: "8px 12px",
              borderTop: index === 0 ? "none" : "1px solid var(--border)",
              fontSize: 13,
              color: "var(--text)",
            }}
          >
            <span>{row.label}</span>
            <span style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {row.chords.map((chord) => (
                <kbd
                  key={chord}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    padding: "2px 7px",
                    border: "1px solid var(--border)",
                    borderRadius: 5,
                    background: "var(--bg-panel)",
                    color: "var(--text-muted)",
                    fontFamily: "var(--font-mono)",
                    fontSize: 11,
                    lineHeight: 1.5,
                    whiteSpace: "nowrap",
                  }}
                >
                  {formatChord(chord, mac)}
                </kbd>
              ))}
            </span>
          </div>
        ))}
      </div>
    </section>
  );

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={t("desktop.command.shortcuts")}
      tabIndex={-1}
      onPointerDown={(event) => {
        backdropPressRef.current = event.target === event.currentTarget;
      }}
      onPointerCancel={() => {
        backdropPressRef.current = false;
      }}
      onClick={(event) => {
        const pressedBackdrop = backdropPressRef.current;
        backdropPressRef.current = false;
        if (pressedBackdrop && event.target === event.currentTarget) onClose();
      }}
      className="settings-dialog-backdrop motion-open-backdrop"
    >
      <div
        className="motion-open-dialog"
        style={{
          display: "flex",
          flexDirection: "column",
          width: 520,
          maxWidth: "calc(100vw - 32px)",
          maxHeight: "calc(100dvh - 32px)",
          overflow: "hidden",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 16px 48px rgba(0, 0, 0, 0.22)",
        }}
      >
        <div className="settings-dialog-header">
          <strong className="settings-dialog-title">{t("desktop.command.shortcuts")}</strong>
          <button
            type="button"
            onClick={onClose}
            title={t("i18n.close")}
            aria-label={t("i18n.close")}
            className="config-close-button settings-dialog-close"
          >
            ×
          </button>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 16,
            padding: 18,
            overflowY: "auto",
          }}
        >
          {renderSection(t("desktop.shortcuts.general"), appRows)}
          {renderSection(t("desktop.shortcuts.composer"), composerRows)}
        </div>
      </div>
    </div>
  );
}

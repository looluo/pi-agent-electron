import { APP_COMMANDS, chordToAccelerator, type AppCommandId } from "./app-commands";
import type { Translate } from "./i18n/types";

export interface AppMenuItem {
  id?: string;
  label?: string;
  role?: string;
  type?: "normal" | "separator" | "submenu" | "checkbox" | "radio";
  accelerator?: string;
  registerAccelerator?: boolean;
  click?: () => void;
  submenu?: AppMenuItem[];
}

export interface BuildAppMenuTemplateOptions {
  mac: boolean;
  packaged: boolean;
  run: (id: AppCommandId) => void;
  t: Translate;
}

export function buildAppMenuTemplate({
  mac,
  packaged,
  run,
  t,
}: BuildAppMenuTemplateOptions): AppMenuItem[] {
  const commandById = new Map(APP_COMMANDS.map((cmd) => [cmd.id, cmd]));

  const commandItem = (id: AppCommandId): AppMenuItem => {
    const command = commandById.get(id);
    if (!command) throw new Error(`Unknown app command: ${id}`);
    return {
      id: command.id,
      label: t(command.label),
      accelerator: chordToAccelerator(command.chords[0]),
      registerAccelerator: false,
      click: () => run(command.id),
    };
  };

  const viewSubmenu: AppMenuItem[] = [
    ...(packaged
      ? []
      : [
          { role: "reload" },
          { role: "toggleDevTools" },
          { type: "separator" as const },
        ]),
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
  ];

  const helpMenu: AppMenuItem = {
    label: t("desktop.menu.help"),
    submenu: [commandItem("app.shortcuts.show")],
  };

  const fileSubmenu: AppMenuItem[] = [
    commandItem("app.session.new"),
    commandItem("app.settings.open"),
    { type: "separator" },
    commandItem("app.tab.close"),
    { type: "separator" },
    mac
      ? { role: "close", accelerator: "" }
      : { label: t("desktop.menu.exit"), role: "quit", accelerator: "" },
  ];

  if (mac) {
    return [
      { role: "appMenu" },
      { label: t("desktop.menu.file"), submenu: fileSubmenu },
      { role: "editMenu" },
      { label: t("desktop.menu.view"), submenu: viewSubmenu },
      { role: "windowMenu" },
      helpMenu,
    ];
  }

  return [
    { label: t("desktop.menu.file"), submenu: fileSubmenu },
    {
      label: t("desktop.menu.edit"),
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "delete" },
        { type: "separator" },
        { role: "selectAll" },
      ],
    },
    { label: t("desktop.menu.view"), submenu: viewSubmenu },
    helpMenu,
  ];
}

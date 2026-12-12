import { app, Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import { buildAppMenuTemplate } from "@/lib/app-menu-template";
import { translateMessage } from "@/lib/i18n/format";
import { getLocalePlugin, getSupportedLocales, resolveBrowserLocale } from "@/lib/i18n/registry";
import type { MessageKey, TranslationParams } from "@/lib/i18n/types";

function loadMessages(): Record<string, Record<string, string>> {
  return Object.fromEntries(
    getSupportedLocales().flatMap((id) => {
      const plugin = getLocalePlugin(id);
      return plugin ? [[id, plugin.messages as Record<string, string>]] : [];
    }),
  );
}

export function installAppMenu(getWindow: () => BrowserWindow | null): void {
  const messages = loadMessages();
  const locale = resolveBrowserLocale([app.getLocale()]);
  const t = (key: MessageKey, params?: TranslationParams) =>
    translateMessage(locale, key, messages, params);
  const template = buildAppMenuTemplate({
    mac: process.platform === "darwin",
    packaged: app.isPackaged,
    run: (id) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) win.webContents.send("pi:menu:command", id);
    },
    t,
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template as MenuItemConstructorOptions[]));
}

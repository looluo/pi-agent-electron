import { ipcMain, shell } from "electron";
import {
  skillsBulkToggle,
  skillsCheck,
  skillsContent,
  skillsInstall,
  skillsList,
  skillsSearch,
  skillsToggle,
  skillsUpdate,
} from "./services/skills";
import { pluginsAction, pluginsCheck, pluginsList } from "./services/plugins";
import { webPluginsList, webPluginsModule } from "./services/web-plugins";
import { sessionExport } from "./services/export";

export function registerSkillsPluginsHandlers(): void {
  // skills
  ipcMain.handle("pi:skills:list", (_e, cwd: string | null) => skillsList(cwd));
  ipcMain.handle("pi:skills:content", (_e, cwd: string | null, filePath: string | null, document?: string | null) =>
    skillsContent(cwd, filePath, document));
  ipcMain.handle("pi:skills:toggle", (_e, cwd: string | null, filePath: string, disable: boolean) =>
    skillsToggle(cwd, filePath, disable));
  ipcMain.handle("pi:skills:bulk-toggle", (_e, cwd: string | null, filePaths: string[], disable: boolean) =>
    skillsBulkToggle(cwd, filePaths ?? [], disable));
  ipcMain.handle("pi:skills:check", (_e, body: Record<string, unknown>) => skillsCheck(body ?? {}));
  ipcMain.handle("pi:skills:install", (_e, body: Record<string, unknown>) => skillsInstall(body ?? {}));
  ipcMain.handle("pi:skills:search", (_e, query: string, limit: unknown) => skillsSearch(query, limit));
  ipcMain.handle("pi:skills:update", (_e, body: Record<string, unknown>) => skillsUpdate(body ?? {}));

  // plugins
  ipcMain.handle("pi:plugins:list", (_e, cwd: string | null) => pluginsList(cwd));
  ipcMain.handle("pi:plugins:check", (_e, body: Record<string, unknown>) =>
    pluginsCheck(body as Parameters<typeof pluginsCheck>[0]));
  ipcMain.handle("pi:plugins:action", (_e, body: Record<string, unknown>) =>
    pluginsAction(body as Parameters<typeof pluginsAction>[0]));

  // web plugins (ADR 0008)
  ipcMain.handle("pi:web-plugins:list", (_e, sessionId: string | null, cwd: string | null) =>
    webPluginsList(sessionId ?? null, cwd ?? null));
  ipcMain.handle(
    "pi:web-plugins:module",
    (_e, params: { sessionId?: string | null; cwd?: string | null; tool?: string | null; request?: string | null }) =>
      webPluginsModule(params ?? {}),
  );

  // export
  ipcMain.handle("pi:sessions:export", async (_e, id: string) => {
    const result = await sessionExport(id);
    if (result.status === 200 && typeof result.body.path === "string") {
      void shell.openPath(result.body.path);
    }
    return result;
  });
}

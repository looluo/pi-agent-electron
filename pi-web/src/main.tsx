import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppShell } from "@/components/AppShell";
import { I18nProvider } from "@/hooks/useI18n";
import "katex/dist/katex.min.css";
import "./globals.css";
// Upstream loads these from app/layout.tsx (settings.css, sidebar.css,
// sidebar-menu.css, system-panels.css, session-info.css; debug-panel.css is
// fork-absent); the fork loads every stylesheet once at the renderer entry.
import "./settings.css";
import "./sidebar.css";
import "./sidebar-menu.css";
import "./system-panels.css";
import "./session-info.css";

// Dev-only shim: Vite applies `define` only at build time for client code,
// so `process.env.NEXT_PUBLIC_*` reads must not throw during development.
if (typeof window !== "undefined" && typeof (window as { process?: unknown }).process === "undefined") {
  (window as { process: unknown }).process = { env: {} };
}

// Mirrors the retired Next.js app/page.tsx composition.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider waitForLocale>
      <AppShell />
    </I18nProvider>
  </StrictMode>,
);

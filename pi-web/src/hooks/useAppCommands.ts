"use client";

import { useEffect, useRef } from "react";
import { appCommandForKeyEvent, type KeyboardEventLike } from "@/lib/app-command-keys";
import type { AppCommandId } from "@/lib/app-commands";

export type AppCommandHandler = () => boolean | void;

interface RegistryEntry {
  invoke: AppCommandHandler;
}

const commandStacks = new Map<AppCommandId, RegistryEntry[]>();

export function registerAppCommand(id: AppCommandId, handler: AppCommandHandler): () => void {
  const entry: RegistryEntry = { invoke: handler };
  const stack = commandStacks.get(id) ?? [];
  stack.push(entry);
  commandStacks.set(id, stack);
  return () => {
    const current = commandStacks.get(id);
    if (!current) return;
    const index = current.lastIndexOf(entry);
    if (index !== -1) current.splice(index, 1);
    if (current.length === 0) commandStacks.delete(id);
  };
}

export function dispatchAppCommand(id: AppCommandId | string): boolean {
  const stack = commandStacks.get(id as AppCommandId);
  const top = stack?.[stack.length - 1];
  if (!top) return false;
  return top.invoke() !== false;
}

export interface AppCommandKeyDownEvent extends KeyboardEventLike {
  defaultPrevented: boolean;
  target: EventTarget | null;
  preventDefault(): void;
  stopPropagation?(): void;
}

function isInsideModal(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = "closest" in target && typeof (target as Element).closest === "function"
    ? (target as Element)
    : "parentElement" in target
      ? (target as { parentElement?: Element | null }).parentElement ?? null
      : null;
  return Boolean(element?.closest?.("[aria-modal='true']"));
}

export function handleAppCommandKeyDown(event: AppCommandKeyDownEvent, mac: boolean): boolean {
  if (event.defaultPrevented || isInsideModal(event.target)) return false;
  const commandId = appCommandForKeyEvent(event, mac);
  if (!commandId) return false;
  if (!dispatchAppCommand(commandId)) return false;
  event.preventDefault();
  event.stopPropagation?.();
  return true;
}

interface NavigatorPlatformLike {
  platform?: string;
  userAgentData?: { platform?: string };
}

export function isMacPlatform(
  nav: NavigatorPlatformLike | undefined =
    typeof navigator === "undefined" ? undefined : navigator as NavigatorPlatformLike,
): boolean {
  const platform = nav?.userAgentData?.platform || nav?.platform || "";
  return /mac/i.test(platform);
}

export function useAppCommand(id: AppCommandId, handler: AppCommandHandler | null): void {
  const handlerRef = useRef<AppCommandHandler | null>(handler);
  handlerRef.current = handler;
  const active = handler !== null;

  useEffect(() => {
    if (!active) return;
    return registerAppCommand(id, () => handlerRef.current?.());
  }, [id, active]);
}

export function useAppCommands(): void {
  useEffect(() => {
    const mac = isMacPlatform();
    const onKeyDown = (event: KeyboardEvent): void => {
      handleAppCommandKeyDown(event, mac);
    };
    window.addEventListener("keydown", onKeyDown, true);
    const unsubscribeMenu = window.pi?.onMenuCommand?.((id) => {
      dispatchAppCommand(id);
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unsubscribeMenu?.();
    };
  }, []);
}

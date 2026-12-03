import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc, type BbNavigate, type PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import type { Codespace, Inventory, rpcContract } from "../contract";

const REFRESH_CHANNEL = "codespaces-changed";

export function isStoppedState(state: string): boolean {
  return ["shutdown", "shuttingdown", "stopped"].includes(state.toLowerCase());
}

export function isRunningState(state: string): boolean {
  return state.toLowerCase() === "available";
}

export function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function useInventory() {
  const rpc = useRpc<typeof rpcContract>();
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    setLoading(true);
    try {
      const next = await rpc.call("list");
      if (sequence.current === request) {
        setInventory(next);
        setError(null);
      }
    } catch (cause) {
      if (sequence.current === request) {
        setError(formatError(cause));
      }
    } finally {
      if (sequence.current === request) {
        setLoading(false);
      }
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
    return () => {
      sequence.current += 1;
    };
  }, [refresh]);

  useRealtime(REFRESH_CHANNEL, () => {
    void refresh();
  });

  return { rpc, inventory, error, loading, refresh };
}

export async function openCodespaceTerminal(args: {
  space: Codespace;
  sdk: PluginBrowserBbSdk;
  navigate: BbNavigate;
  startCodespace: (name: string) => Promise<unknown>;
}): Promise<{ opened: boolean; title: string; terminalId: string }> {
  const { space, sdk, navigate, startCodespace } = args;
  const label = space.displayName || space.name;
  const isConnectedHost =
    space.hostId !== null && space.hostPhase === "active" && space.hostStatus === "connected";

  let session;
  if (isConnectedHost && space.hostId !== null) {
    session = await sdk.terminals.create({
      cols: 120,
      rows: 32,
      scope: { kind: "host_path", hostId: space.hostId, cwd: null },
      start: { mode: "shell" },
      title: `Codespace · ${label}`,
    });
  } else {
    if (isStoppedState(space.state)) {
      await startCodespace(space.name);
    }
    const config = await sdk.system.config();
    if (!config.primaryHostId) {
      throw new Error(
        "No local BB host is connected to launch Codespaces SSH. Connect this Codespace to BB or pair your primary host first.",
      );
    }
    session = await sdk.terminals.create({
      cols: 120,
      rows: 32,
      scope: { kind: "host_path", hostId: config.primaryHostId, cwd: null },
      start: { mode: "argv", argv: ["gh", "codespace", "ssh", "--codespace", space.name] },
      title: `SSH · ${label}`,
    });
  }
  const opened = await navigate.experimental_openTerminal({ terminalId: session.id });
  return { opened, title: session.title, terminalId: session.id };
}

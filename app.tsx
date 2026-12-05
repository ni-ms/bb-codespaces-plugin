import { useEffect, useId, useRef, useState } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useSdk,
  type PluginMachineProviderInputsProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "./components/ui/button";
import type { Codespace } from "./contract";
import { MACHINE_PROVIDER_ID } from "./shared";
import type { CardAction } from "./ui/codespace-card";
import {
  AfterConnectingFooter,
  CodespaceListSection,
  CodespacesHeader,
  CodespacesNotices,
  CreatedCodespaceBanner,
  EmptyState,
} from "./ui/codespace-page-parts";
import { CreateCodespaceForm } from "./ui/create-codespace-form";
import { GitHubSignIn } from "./ui/github-sign-in";
import { formatError, isRunningState, isStoppedState, openCodespaceTerminal, useInventory } from "./ui/inventory";

export { CreateCodespaceForm, GitHubSignIn };

function noticeForAction(action: "start" | "reconnect" | "stop" | "delete", displayName: string): string {
  const map = {
    stop: `Stop requested for ${displayName}. Saved files remain in the Codespace.`,
    delete: `Delete requested for ${displayName}. The Codespace and its files will be removed from GitHub.`,
    reconnect: `Reconnect requested for ${displayName}. Follow progress in Settings → Machines or refresh.`,
    start: `Start requested for ${displayName}. Refresh to check its state.`,
  };
  return map[action];
}

function usePageActions(refresh: () => Promise<void>, rpc: ReturnType<typeof useInventory>["rpc"]) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [pending, setPending] = useState<{ name: string; action: CardAction } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const pendingRef = useRef(false);

  const runAction = async (name: string, action: CardAction, task: () => Promise<void>) => {
    if (pendingRef.current) {
      return;
    }
    pendingRef.current = true;
    setPending({ name, action });
    setActionError(null);
    setNotice(null);
    setConfirmStop(null);
    setConfirmDelete(null);
    try {
      await task();
      await refresh();
    } catch (cause) {
      setActionError(formatError(cause));
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  };

  const perform = (action: "connect" | "start" | "reconnect" | "stop" | "delete", space: Codespace) =>
    void runAction(space.name, action, async () => {
      if (action === "connect") {
        const { hostId } = await rpc.call("connect", { name: space.name });
        setNotice(`BB machine setup requested (${hostId}). Follow provisioning in Settings → Machines. Refresh here to update the link.`);
        return;
      }
      await rpc.call(action, { name: space.name });
      setNotice(noticeForAction(action, space.displayName));
    });

  const handleOpenTerminal = (space: Codespace) =>
    void runAction(space.name, "terminal", async () => {
      const outcome = await openCodespaceTerminal({
        space,
        sdk,
        navigate,
        startCodespace: name => rpc.call("start", { name }),
      });
      if (!outcome.opened) {
        setNotice(`Started terminal ${outcome.title} (${outcome.terminalId}), but this view has no terminal panel.`);
      }
    });

  return { pending, actionError, notice, confirmStop, setConfirmStop, confirmDelete, setConfirmDelete, perform, handleOpenTerminal };
}

export function CodespacesPage() {
  const { rpc, inventory, error, loading, refresh } = useInventory();
  const actions = usePageActions(refresh, rpc);
  const [query, setQuery] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [created, setCreated] = useState<Codespace | null>(null);
  const [accountEpoch, setAccountEpoch] = useState(0);
  const searchId = useId();

  const ready = inventory?.ready === true && error === null;
  const blocked = actions.pending !== null || authBusy || createBusy;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <main className="mx-auto w-full max-w-5xl space-y-5 px-4 py-5 md:px-6 md:py-6">
        <CodespacesHeader
          ready={ready}
          disabled={blocked || !ready}
          loading={loading}
          refreshDisabled={loading || blocked}
          onNewCodespace={() => setCreateOpen(true)}
          onRefresh={() => {
            void refresh();
          }}
        />
        <div className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
          <p>
            <span className="font-medium text-foreground">Create or connect a Codespace.</span> BB installs its remote daemon; you can then select the machine for a project or workflow. Starting or connecting a stopped Codespace uses GitHub compute allowance.
          </p>
        </div>
        <CodespacesNotices error={error} actionError={actions.actionError} notice={actions.notice} />
        {inventory !== null ? (
          <GitHubSignIn
            ready={ready}
            disabled={actions.pending !== null || createBusy}
            onBusyChange={setAuthBusy}
            onSuccess={() => {
              setAccountEpoch(current => current + 1);
              void refresh();
            }}
          />
        ) : null}
        {inventory !== null && !inventory.ready && inventory.message !== null ? (
          <p className="text-sm text-muted-foreground">{inventory.message}</p>
        ) : null}
        <CreateCodespaceForm
          open={createOpen && ready}
          accountEpoch={accountEpoch}
          disabled={actions.pending !== null || authBusy || !ready}
          onBusyChange={setCreateBusy}
          onClose={() => setCreateOpen(false)}
          onCreated={space => {
            setCreated(space);
            setCreateOpen(false);
            void refresh();
          }}
        />
        {created !== null ? (
          <CreatedCodespaceBanner
            created={created}
            disabled={blocked || !ready}
            onConnect={() => actions.perform("connect", created)}
            onDismiss={() => setCreated(null)}
          />
        ) : null}
        {inventory === null && error === null ? <EmptyState>Loading Codespaces…</EmptyState> : null}
        {inventory?.ready ? (
          <CodespaceListSection
            spaces={inventory.codespaces}
            query={query}
            searchId={searchId}
            disabled={blocked || !ready}
            pending={actions.pending}
            confirmStop={actions.confirmStop}
            confirmDelete={actions.confirmDelete}
            onQueryChange={setQuery}
            onPerform={actions.perform}
            onRequestStop={name => {
              actions.setConfirmDelete(null);
              actions.setConfirmStop(name);
            }}
            onCancelStop={() => actions.setConfirmStop(null)}
            onRequestDelete={name => {
              actions.setConfirmStop(null);
              actions.setConfirmDelete(name);
            }}
            onCancelDelete={() => actions.setConfirmDelete(null)}
            onOpenTerminal={actions.handleOpenTerminal}
          />
        ) : null}
        <AfterConnectingFooter />
      </main>
    </div>
  );
}

function readInitialCodespaceName(value: PluginMachineProviderInputsProps["value"]): string {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && typeof value.name === "string") {
    return value.name;
  }
  return "";
}

export function CodespaceMachineInputs({ value, onChange }: PluginMachineProviderInputsProps) {
  const { inventory, error, loading, refresh } = useInventory();
  const [name, setName] = useState(readInitialCodespaceName(value));
  const selectId = useId();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const selected = inventory?.codespaces.find(space => space.name === name);
  const selectable = selected !== undefined && selected.hostId === null && (isStoppedState(selected.state) || isRunningState(selected.state));
  const ready = inventory?.ready === true && error === null && selectable;

  useEffect(() => {
    onChangeRef.current(
      ready
        ? { status: "ready", value: { name } }
        : { status: "blocked", reason: error ?? inventory?.message ?? "Choose an unlinked Codespace to connect." },
    );
  }, [ready, name, error, inventory?.message]);

  return (
    <div className="space-y-3 text-sm">
      <div className="space-y-1.5">
        <label htmlFor={selectId} className="font-medium">
          Existing Codespace
        </label>
        <select
          id={selectId}
          value={name}
          onChange={event => setName(event.target.value)}
          disabled={loading || inventory?.ready !== true}
          className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <option value="">{loading ? "Loading Codespaces…" : "Choose a Codespace"}</option>
          {inventory?.codespaces.map(space => (
            <option
              key={space.name}
              value={space.name}
              disabled={space.hostId !== null || (!isStoppedState(space.state) && !isRunningState(space.state))}
            >
              {space.displayName} · {space.repository} · {space.hostId !== null ? "Already linked" : space.state}
            </option>
          ))}
        </select>
      </div>
      {error !== null ? <p role="alert" className="text-destructive">{error}</p> : null}
      {inventory !== null && !inventory.ready ? (
        <p role="alert" className="text-muted-foreground">
          {inventory.message} Run <code>gh auth refresh -h github.com -s codespace</code> on the BB server if access is missing.
        </p>
      ) : null}
      {inventory?.ready && inventory.codespaces.length === 0 ? (
        <p className="text-muted-foreground">No Codespaces found. Create one on GitHub, then refresh.</p>
      ) : null}
      <Button size="sm" variant="outline" disabled={loading} onClick={() => { void refresh(); }}>
        Refresh Codespaces
      </Button>
      <p className="text-xs text-muted-foreground">
        BB will start the selected Codespace if needed and install its remote daemon. Agent CLI login and project setup are separate.
      </p>
    </div>
  );
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: "codespaces", title: "Codespaces", icon: "Cloud", path: "codespaces", component: CodespacesPage });
  app.slots.experimental_machineProviderInputs({ machineProviderId: MACHINE_PROVIDER_ID, component: CodespaceMachineInputs });
});

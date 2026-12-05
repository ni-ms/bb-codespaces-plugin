import type { ReactNode } from "react";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { Button, buttonVariants } from "../components/ui/button";
import { Icon } from "../components/ui/icon";
import { Input } from "../components/ui/input";
import type { Codespace } from "../contract";
import { cn } from "../lib/utils";
import { CodespaceCard, type CardAction } from "./codespace-card";
import { isRunningState } from "./inventory";

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

export function CodespacesHeader({
  ready,
  disabled,
  loading,
  refreshDisabled,
  onNewCodespace,
  onRefresh,
}: {
  ready: boolean;
  disabled: boolean;
  loading: boolean;
  refreshDisabled: boolean;
  onNewCodespace: () => void;
  onRefresh: () => void;
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-1">
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <Icon name="Cloud" className="size-5" />
          Codespaces
        </h1>
        <p className="text-sm text-muted-foreground">Use your GitHub development environments as BB machines.</p>
      </div>
      <div className="flex gap-2">
        {ready ? (
          <Button disabled={disabled} onClick={onNewCodespace}>
            <Icon name="Plus" className="size-4" />
            New Codespace
          </Button>
        ) : null}
        <Button variant="outline" disabled={refreshDisabled} onClick={onRefresh} aria-label="Refresh Codespaces">
          <Icon name="RefreshCw" className={cn("size-4", loading && "animate-spin")} />
          {loading ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
    </header>
  );
}

export function CodespacesNotices({
  error,
  actionError,
  notice,
}: {
  error: string | null;
  actionError: string | null;
  notice: string | null;
}) {
  return (
    <>
      {error !== null ? (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          Could not refresh Codespaces: {error}
        </p>
      ) : null}
      {actionError !== null ? (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          {actionError}
        </p>
      ) : null}
      {notice !== null ? (
        <p role="status" className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
          {notice}
        </p>
      ) : null}
    </>
  );
}

export function CreatedCodespaceBanner({
  created,
  disabled,
  onConnect,
  onDismiss,
}: {
  created: Codespace;
  disabled: boolean;
  onConnect: () => void;
  onDismiss: () => void;
}) {
  return (
    <section aria-label="Created Codespace" className="space-y-2 rounded-lg border border-border bg-muted/30 p-4 text-sm">
      <h2 className="font-medium">Codespace created</h2>
      <p>
        {created.displayName || created.name} · {created.repository}
      </p>
      <p className="text-xs text-muted-foreground">
        GitHub is provisioning this environment. Connect when it is ready; refresh to check its latest state.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={disabled} onClick={onConnect}>
          Connect created Codespace to BB
        </Button>
        <UrlLink href={created.url} className={buttonVariants({ size: "sm", variant: "outline" })}>
          Open created Codespace on GitHub
        </UrlLink>
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </section>
  );
}

export function CodespaceListSection({
  spaces,
  query,
  searchId,
  disabled,
  pending,
  confirmStop,
  confirmDelete,
  onQueryChange,
  onPerform,
  onRequestStop,
  onCancelStop,
  onRequestDelete,
  onCancelDelete,
  onOpenTerminal,
}: {
  spaces: Codespace[];
  query: string;
  searchId: string;
  disabled: boolean;
  pending: { name: string; action: CardAction } | null;
  confirmStop: string | null;
  confirmDelete: string | null;
  onQueryChange: (value: string) => void;
  onPerform: (action: "connect" | "start" | "reconnect" | "stop" | "delete", space: Codespace) => void;
  onRequestStop: (name: string) => void;
  onCancelStop: () => void;
  onRequestDelete: (name: string) => void;
  onCancelDelete: () => void;
  onOpenTerminal: (space: Codespace) => void;
}) {
  const filtered = spaces.filter(space =>
    `${space.displayName} ${space.repository} ${space.name}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-muted-foreground">
          {spaces.length} Codespace{spaces.length === 1 ? "" : "s"} · {spaces.filter(s => isRunningState(s.state)).length} running ·{" "}
          {spaces.filter(s => s.hostId !== null).length} linked to BB
        </div>
        <div className="w-full sm:w-72">
          <label htmlFor={searchId} className="sr-only">
            Filter Codespaces
          </label>
          <Input
            id={searchId}
            placeholder="Filter by name or repository"
            value={query}
            onChange={event => onQueryChange(event.target.value)}
          />
        </div>
      </div>
      {spaces.length === 0 ? (
        <EmptyState>
          No Codespaces found for this GitHub account. Choose New Codespace to create one here, or{" "}
          <UrlLink href="https://github.com/codespaces" className="underline underline-offset-4">
            open GitHub Codespaces
          </UrlLink>
          .
        </EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState>No Codespaces match this filter.</EmptyState>
      ) : (
        <ul className="space-y-3">
          {filtered.map(space => (
            <CodespaceCard
              key={space.name}
              space={space}
              disabled={disabled}
              pendingAction={pending?.name === space.name ? pending.action : null}
              confirmingStop={confirmStop === space.name}
              confirmingDelete={confirmDelete === space.name}
              onPerform={onPerform}
              onRequestStop={onRequestStop}
              onCancelStop={onCancelStop}
              onRequestDelete={onRequestDelete}
              onCancelDelete={onCancelDelete}
              onOpenTerminal={onOpenTerminal}
            />
          ))}
        </ul>
      )}
    </>
  );
}

export function AfterConnectingFooter() {
  return (
    <section className="space-y-2 border-t border-border pt-4 text-xs text-muted-foreground" aria-label="Using Codespaces with BB">
      <h2 className="text-sm font-medium text-foreground">After connecting</h2>
      <p>
        Add the existing <code>/workspaces/…</code> checkout in your BB project settings. Install and sign in to your agent CLIs on the Codespace. Your main BB server must stay awake and reachable.
      </p>
      <p>
        Codespaces idle timeouts and maximum session limits still apply. This plugin does not keep compute awake or automatically restart interrupted agent work. Removing the BB machine preserves the Codespace.
      </p>
    </section>
  );
}

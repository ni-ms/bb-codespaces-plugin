import type { ReactNode } from "react";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { Button, buttonVariants } from "../components/ui/button";
import { Icon } from "../components/ui/icon";
import type { Codespace } from "../contract";
import { cn } from "../lib/utils";
import { isRunningState, isStoppedState } from "./inventory";
import { MachinePanel } from "./machine-panel";

export type CardAction = "connect" | "start" | "reconnect" | "stop" | "delete" | "machine" | "terminal";
export type ConfirmKind = "stop" | "delete" | "machine";
export type PerformAction = "connect" | "start" | "reconnect" | "stop" | "delete";

const HOST_PHASE_LABELS: Record<string, string> = {
  removing: "Removing… · Finish removal in Settings → Machines.",
  suspended: "Paused · Choose Resume to reconnect.",
  suspending: "Pausing…",
  resuming: "Connecting to BB…",
  creating: "Connecting to BB…",
};

const HOST_STATUS_LABELS: Record<string, string> = {
  connected: "Connected",
  disconnected: "Disconnected · Choose Reconnect.",
};

function stateBadgeStyle(state: string): string {
  if (isRunningState(state)) {
    return "bg-success/10 text-success";
  }
  if (isStoppedState(state)) {
    return "bg-muted text-muted-foreground";
  }
  return "bg-secondary text-secondary-foreground";
}

function hostSummaryLabel(space: Codespace): string {
  const byPhase = space.hostPhase ? HOST_PHASE_LABELS[space.hostPhase] : undefined;
  const byStatus = space.hostStatus ? HOST_STATUS_LABELS[space.hostStatus] : undefined;
  return byPhase ?? byStatus ?? "Check connection and setup in Settings → Machines.";
}

function ConfirmPanel({
  label,
  confirmLabel,
  disabled,
  onConfirm,
  onCancel,
  children,
}: {
  label: string;
  confirmLabel: string;
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <div role="group" aria-label={label} className="space-y-3 border-t border-border bg-muted/30 p-4 text-sm">
      <p>{children}</p>
      <div className="flex gap-2">
        <Button size="sm" variant="destructive" disabled={disabled} onClick={onConfirm}>
          {confirmLabel}
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function CodespacePrimaryAction({
  space,
  running,
  stopped,
  disabled,
  pendingAction,
  onPerform,
}: {
  space: Codespace;
  running: boolean;
  stopped: boolean;
  disabled: boolean;
  pendingAction: CardAction | null;
  onPerform: (action: "connect" | "start" | "reconnect", space: Codespace) => void;
}) {
  if (space.hostId === null) {
    return (
      <Button size="sm" disabled={disabled || (!running && !stopped)} onClick={() => onPerform("connect", space)}>
        <Icon name="Plug" className="size-3.5" />
        {pendingAction === "connect" ? "Connecting…" : "Connect to BB"}
      </Button>
    );
  }
  return (
    <span className="mr-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
      <Icon name="Link" className="size-3.5" />
      Linked to BB
    </span>
  );
}

function LinkedLifecycleButtons({
  space,
  stopped,
  disabled,
  pendingAction,
  onPerform,
}: {
  space: Codespace;
  stopped: boolean;
  disabled: boolean;
  pendingAction: CardAction | null;
  onPerform: (action: "connect" | "start" | "reconnect", space: Codespace) => void;
}) {
  const showReconnect = space.hostPhase === "active" && space.hostStatus === "disconnected";
  const showResume = space.hostPhase === "suspended";
  const showStart = space.hostId === null && stopped;

  return (
    <>
      {showReconnect ? (
        <Button size="sm" disabled={disabled} onClick={() => onPerform("reconnect", space)}>
          <Icon name="RotateCcw" className="size-3.5" />
          {pendingAction === "reconnect" ? "Reconnecting…" : "Reconnect"}
        </Button>
      ) : null}
      {showResume ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onPerform("reconnect", space)}>
          <Icon name="Play" className="size-3.5" />
          {pendingAction === "reconnect" ? "Resuming…" : "Resume"}
        </Button>
      ) : null}
      {showStart ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onPerform("start", space)}>
          <Icon name="Play" className="size-3.5" />
          {pendingAction === "start" ? "Starting…" : "Start"}
        </Button>
      ) : null}
    </>
  );
}

function CodespaceCardActions({
  space,
  disabled,
  pendingAction,
  onPerform,
  onRequestConfirm,
  onOpenTerminal,
}: {
  space: Codespace;
  disabled: boolean;
  pendingAction: CardAction | null;
  onPerform: (action: PerformAction, space: Codespace) => void;
  onRequestConfirm: (kind: ConfirmKind, name: string) => void;
  onOpenTerminal: (space: Codespace) => void;
}) {
  const running = isRunningState(space.state);
  const stopped = isStoppedState(space.state);
  const activeCompute = !space.hostPhase || space.hostPhase !== "removing";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <CodespacePrimaryAction
        space={space}
        running={running}
        stopped={stopped}
        disabled={disabled}
        pendingAction={pendingAction}
        onPerform={onPerform}
      />
      <LinkedLifecycleButtons
        space={space}
        stopped={stopped}
        disabled={disabled}
        pendingAction={pendingAction}
        onPerform={onPerform}
      />
      {activeCompute && (running || stopped) ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onOpenTerminal(space)}>
          <Icon name="Terminal" className="size-3.5" />
          {pendingAction === "terminal" ? "Opening terminal…" : "Terminal"}
        </Button>
      ) : null}
      {running && activeCompute ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onRequestConfirm("stop", space.name)}>
          <Icon name="Square" className="size-3.5" />
          {pendingAction === "stop" ? "Stopping…" : "Stop…"}
        </Button>
      ) : null}
      {activeCompute ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onRequestConfirm("machine", space.name)}>
          <Icon name="Cpu" className="size-3.5" />
          {pendingAction === "machine" ? "Changing machine…" : "Machine…"}
        </Button>
      ) : null}
      {activeCompute ? (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onRequestConfirm("delete", space.name)}>
          <Icon name="Trash2" className="size-3.5" />
          {pendingAction === "delete" ? "Deleting…" : "Delete…"}
        </Button>
      ) : null}
      <UrlLink href={space.url} className={buttonVariants({ variant: "ghost", size: "sm" })}>
        <Icon name="ExternalLink" className="size-3.5" />
        Open on GitHub
      </UrlLink>
    </div>
  );
}

export function CodespaceCard({
  space,
  disabled,
  pendingAction,
  confirming,
  onPerform,
  onRequestConfirm,
  onCancelConfirm,
  onChangeMachine,
  onOpenTerminal,
}: {
  space: Codespace;
  disabled: boolean;
  pendingAction: CardAction | null;
  confirming: ConfirmKind | null;
  onPerform: (action: PerformAction, space: Codespace) => void;
  onRequestConfirm: (kind: ConfirmKind, name: string) => void;
  onCancelConfirm: () => void;
  onChangeMachine: (space: Codespace, machine: string) => void;
  onOpenTerminal: (space: Codespace) => void;
}) {
  return (
    <li className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <h2 className="break-words text-sm font-semibold">{space.displayName || space.name}</h2>
            <p className="break-all text-sm text-muted-foreground">{space.repository}</p>
          </div>
          <span className={cn("rounded-full px-2 py-1 text-xs font-medium", stateBadgeStyle(space.state))}>{space.state}</span>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="break-all font-mono">{space.name}</span>
          <span>{space.machineName || "Machine type unavailable"}</span>
        </div>
        {space.hostId !== null ? (
          <p className="break-all text-xs text-muted-foreground">
            BB machine: <code>{space.hostId}</code> · {hostSummaryLabel(space)}
          </p>
        ) : null}
        <CodespaceCardActions
          space={space}
          disabled={disabled}
          pendingAction={pendingAction}
          onPerform={onPerform}
          onRequestConfirm={onRequestConfirm}
          onOpenTerminal={onOpenTerminal}
        />
      </div>
      {confirming === "stop" ? (
        <ConfirmPanel
          label={`Confirm stop ${space.displayName}`}
          confirmLabel="Confirm stop"
          disabled={disabled}
          onConfirm={() => onPerform("stop", space)}
          onCancel={onCancelConfirm}
        >
          Stop <strong>{space.displayName}</strong>? Running agents, terminals, and development servers will be interrupted. Saved files remain.
        </ConfirmPanel>
      ) : null}
      {confirming === "delete" ? (
        <ConfirmPanel
          label={`Confirm delete ${space.displayName}`}
          confirmLabel="Confirm delete"
          disabled={disabled}
          onConfirm={() => onPerform("delete", space)}
          onCancel={onCancelConfirm}
        >
          Delete <strong>{space.displayName}</strong>? The Codespace and its files are permanently removed from GitHub. This cannot be undone.
        </ConfirmPanel>
      ) : null}
      {confirming === "machine" ? (
        <MachinePanel
          space={space}
          disabled={disabled}
          onConfirm={machine => onChangeMachine(space, machine)}
          onCancel={onCancelConfirm}
        />
      ) : null}
    </li>
  );
}

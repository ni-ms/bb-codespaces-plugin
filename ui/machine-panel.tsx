import { useEffect, useId, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../components/ui/button";
import type { Codespace, CodespaceMachine, rpcContract } from "../contract";
import { SELECT_CLASS_NAME } from "./create-form-fields";
import { formatError } from "./inventory";

function formatMachine(item: CodespaceMachine): string {
  return `${item.name} · ${item.displayName || `${item.cpus} cores, ${Math.round(item.memoryBytes / 1024 ** 3)} GB RAM`}`;
}

function renderMachineOptions(machines: CodespaceMachine[] | null, error: string | null, space: Codespace) {
  if (machines === null) {
    return (
      <option value={space.machineName}>
        {error === null ? "Loading available machines…" : "Could not load machine types"}
      </option>
    );
  }
  if (machines.length === 0) {
    return <option value={space.machineName}>No machine types available</option>;
  }
  const hasCurrent = machines.some(item => item.name === space.machineName);
  const currentLabel = !space.machineName || space.machineName === "Unknown"
    ? "Choose a machine type"
    : `${space.machineName} (current)`;
  return (
    <>
      {hasCurrent ? null : <option value={space.machineName}>{currentLabel}</option>}
      {machines.map(item => (
        <option key={item.name} value={item.name}>
          {formatMachine(item)}
          {item.name === space.machineName ? " (current)" : ""}
        </option>
      ))}
    </>
  );
}

export function MachinePanel({
  space,
  disabled,
  onConfirm,
  onCancel,
}: {
  space: Codespace;
  disabled: boolean;
  onConfirm: (machine: string) => void;
  onCancel: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const selectId = useId();
  const [machines, setMachines] = useState<CodespaceMachine[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [machine, setMachine] = useState(space.machineName);

  useEffect(() => {
    let active = true;
    rpc.call("codespace_machines", { name: space.name }).then(
      result => {
        if (active) {
          setMachines(result.machines);
        }
      },
      cause => {
        if (active) {
          setError(formatError(cause));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [rpc, space.name]);

  const changed = machines !== null && machine !== space.machineName && machines.some(item => item.name === machine);

  return (
    <div role="group" aria-label={`Change machine type for ${space.displayName}`} className="space-y-3 border-t border-border bg-muted/30 p-4 text-sm">
      <label htmlFor={selectId} className="block font-medium">
        New machine type
      </label>
      <select
        id={selectId}
        className={SELECT_CLASS_NAME}
        value={machine}
        disabled={disabled || machines === null || machines.length === 0}
        onChange={event => setMachine(event.target.value)}
      >
        {renderMachineOptions(machines, error, space)}
      </select>
      {error !== null ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <p className="text-xs text-muted-foreground">
        The new machine type applies the next time the Codespace starts. Files are kept; larger machines use compute allowance faster.
      </p>
      <div className="flex gap-2">
        <Button size="sm" disabled={disabled || !changed} onClick={() => onConfirm(machine)}>
          Change machine
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import type { CodespaceMachine, rpcContract } from "../contract";
import { formatError } from "./inventory";

export const BLANK_CODESPACE_REPO = "github/codespaces-blank";
export const SELECT_CLASS_NAME =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

export function validRepository(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_.-]+$/.test(value) && value.length <= 250;
}

export function validIdleTimeout(idle: string): boolean {
  const minutes = Number(idle);
  return Number.isInteger(minutes) && minutes >= 5 && minutes <= 240;
}

type FormRpc = ReturnType<typeof useRpc<typeof rpcContract>>;

export function useRepositoriesLoader(open: boolean, accountEpoch: number, rpc: FormRpc) {
  const [repositories, setRepositories] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const loadedEpoch = useRef<number | null>(null);

  useEffect(() => {
    if (!open || loadedEpoch.current === accountEpoch) {
      return;
    }
    let disposed = false;
    setLoading(true);
    setError(null);
    setRepositories([]);
    rpc.call("repositories").then(
      result => {
        if (!disposed) {
          loadedEpoch.current = accountEpoch;
          setRepositories(result.repositories);
          setTruncated(result.truncated);
        }
      },
      cause => {
        if (!disposed) {
          setError(formatError(cause));
        }
      },
    ).finally(() => {
      if (!disposed) {
        setLoading(false);
      }
    });
    return () => {
      disposed = true;
    };
  }, [open, accountEpoch, rpc]);

  return { repositories, loading, error, truncated };
}

export function useMachinesLoader(open: boolean, repository: string, frozen: boolean, rpc: FormRpc) {
  const [machines, setMachines] = useState<CodespaceMachine[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    if (!open || !validRepository(repository) || frozen) {
      return;
    }
    const request = ++sequence.current;
    setMachines([]);
    setError(null);
    setLoading(true);
    const timer = setTimeout(() => {
      rpc.call("machines", { repository }).then(
        result => {
          if (sequence.current === request) {
            setMachines(result.machines);
          }
        },
        cause => {
          if (sequence.current === request) {
            setError(formatError(cause));
          }
        },
      ).finally(() => {
        if (sequence.current === request) {
          setLoading(false);
        }
      });
    }, 300);
    return () => {
      clearTimeout(timer);
      sequence.current += 1;
    };
  }, [open, repository, rpc, frozen]);

  return { machines, loading, error };
}

export function RepositoryField({
  id,
  repoChoice,
  manualRepo,
  disabled,
  state,
  onSelectRepo,
  onManualChange,
}: {
  id: string;
  repoChoice: string;
  manualRepo: string;
  disabled: boolean;
  state: ReturnType<typeof useRepositoriesLoader>;
  onSelectRepo: (value: string) => void;
  onManualChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={`${id}-repo`} className="text-sm font-medium">
        Repository
      </label>
      <select
        id={`${id}-repo`}
        className={SELECT_CLASS_NAME}
        value={repoChoice}
        disabled={disabled || state.loading}
        onChange={event => onSelectRepo(event.target.value)}
      >
        <option value="">{state.loading ? "Loading your repositories…" : "Choose a repository"}</option>
        <option value={BLANK_CODESPACE_REPO}>Blank Codespace ({BLANK_CODESPACE_REPO})</option>
        {state.repositories.filter(name => name !== BLANK_CODESPACE_REPO).map(name => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
        <option value="__manual__">Enter another repository…</option>
      </select>
      {repoChoice === "__manual__" ? (
        <Input
          aria-label="Repository owner/name"
          placeholder="owner/repository"
          value={manualRepo}
          disabled={disabled}
          onChange={event => onManualChange(event.target.value)}
        />
      ) : null}
      {state.error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {state.error} Choose “Enter another repository…” to provide its name.
        </p>
      ) : null}
      {state.truncated ? (
        <p className="text-xs text-muted-foreground">Showing recent repositories. Choose “Enter another repository…” if yours is missing.</p>
      ) : null}
    </div>
  );
}

export function MachineField({
  id,
  repository,
  machine,
  disabled,
  state,
  onSelectMachine,
}: {
  id: string;
  repository: string;
  machine: string;
  disabled: boolean;
  state: ReturnType<typeof useMachinesLoader>;
  onSelectMachine: (value: string) => void;
}) {
  const showEmpty = validRepository(repository) && !state.loading && state.error === null && state.machines.length === 0;
  return (
    <div className="space-y-1.5">
      <label htmlFor={`${id}-machine`} className="text-sm font-medium">
        Machine type
      </label>
      <select
        id={`${id}-machine`}
        className={SELECT_CLASS_NAME}
        value={machine}
        disabled={disabled || state.loading || !validRepository(repository)}
        onChange={event => onSelectMachine(event.target.value)}
      >
        <option value="">{state.loading ? "Loading available machines…" : "Choose a machine type"}</option>
        {state.machines.map(item => (
          <option key={item.name} value={item.name}>
            {item.displayName || item.name} · {item.cpus} cores · {Math.round(item.memoryBytes / 1024 ** 3)} GB RAM
          </option>
        ))}
      </select>
      {state.error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {state.error} Choose the repository again to retry.
        </p>
      ) : null}
      {showEmpty ? <p className="text-xs text-muted-foreground">No machine types loaded for this repository.</p> : null}
    </div>
  );
}

export function MetadataFields({
  id,
  refValue,
  displayName,
  idle,
  disabled,
  onRefChange,
  onDisplayNameChange,
  onIdleChange,
}: {
  id: string;
  refValue: string;
  displayName: string;
  idle: string;
  disabled: boolean;
  onRefChange: (value: string) => void;
  onDisplayNameChange: (value: string) => void;
  onIdleChange: (value: string) => void;
}) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor={`${id}-branch`} className="text-sm font-medium">
            Branch or ref <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            id={`${id}-branch`}
            placeholder="Repository default"
            value={refValue}
            maxLength={250}
            disabled={disabled}
            onChange={event => onRefChange(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${id}-name`} className="text-sm font-medium">
            Display name <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            id={`${id}-name`}
            value={displayName}
            maxLength={48}
            disabled={disabled}
            onChange={event => onDisplayNameChange(event.target.value)}
          />
        </div>
      </div>
      <div className="max-w-xs space-y-1.5">
        <label htmlFor={`${id}-idle`} className="text-sm font-medium">
          Idle timeout (minutes)
        </label>
        <Input
          id={`${id}-idle`}
          type="number"
          min={5}
          max={240}
          step={1}
          value={idle}
          disabled={disabled}
          onChange={event => onIdleChange(event.target.value)}
        />
        <p className="text-xs text-muted-foreground">5–240 minutes. Organization policy may set a lower limit.</p>
      </div>
    </>
  );
}

export function CreateErrorBanner({
  error,
  pending,
  onReset,
}: {
  error: string;
  pending: boolean;
  onReset: () => void;
}) {
  return (
    <div className="space-y-2 rounded-md border border-destructive/30 p-3 text-sm">
      <p role="alert" className="text-destructive">
        {error}
      </p>
      <p className="text-xs text-muted-foreground">
        GitHub may already have received this request. Retry uses the same request ID and settings to avoid creating another Codespace.
      </p>
      <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onReset}>
        Start a different request
      </Button>
    </div>
  );
}

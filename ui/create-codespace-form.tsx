import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../components/ui/button";
import { Icon } from "../components/ui/icon";
import type { Codespace, CreateInput, rpcContract } from "../contract";
import {
  CreateErrorBanner,
  MachineField,
  MetadataFields,
  RepositoryField,
  useMachinesLoader,
  useRepositoriesLoader,
  validIdleTimeout,
  validRepository,
} from "./create-form-fields";
import { formatError } from "./inventory";

function useCreateSubmission({
  rpc,
  disabled,
  valid,
  buildPayload,
  onCreated,
  onBusyChange,
}: {
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>;
  disabled: boolean;
  valid: boolean;
  buildPayload: () => CreateInput;
  onCreated: (space: Codespace) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<CreateInput | null>(null);
  const pendingRef = useRef(false);
  const attemptRef = useRef<CreateInput | null>(null);
  const busyRef = useRef(onBusyChange);
  busyRef.current = onBusyChange;

  useEffect(() => {
    busyRef.current(pending);
  }, [pending]);

  const reset = () => {
    attemptRef.current = null;
    setSubmitted(null);
    setError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pendingRef.current || disabled) {
      return;
    }
    if (attemptRef.current === null) {
      if (!valid) {
        return;
      }
      attemptRef.current = buildPayload();
      setSubmitted(attemptRef.current);
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      const space = await rpc.call("create", attemptRef.current);
      reset();
      onCreated(space);
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  return { pending, error, frozen: submitted !== null, submit, reset };
}

function CreateFormFooter({
  pending,
  frozen,
  submitDisabled,
}: {
  pending: boolean;
  frozen: boolean;
  submitDisabled: boolean;
}) {
  const label = pending ? "Creating Codespace…" : frozen ? "Retry creation" : "Create Codespace";
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <p className="text-xs text-muted-foreground">
        Creating a Codespace starts billable compute and storage usage. Your included GitHub allowance applies; additional usage can incur charges. This creates the environment first. Connect it to BB after GitHub finishes provisioning.
      </p>
      <Button type="submit" disabled={submitDisabled}>
        <Icon name="Plus" className="size-4" />
        {label}
      </Button>
    </div>
  );
}

export function CreateCodespaceForm({ open, accountEpoch, disabled, onClose, onCreated, onBusyChange }: {
  open: boolean;
  accountEpoch: number;
  disabled: boolean;
  onClose: () => void;
  onCreated: (space: Codespace) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [repoChoice, setRepoChoice] = useState("");
  const [manualRepo, setManualRepo] = useState("");
  const [machine, setMachine] = useState("");
  const [ref, setRef] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [idle, setIdle] = useState("30");
  const id = useId();

  const repository = (repoChoice === "__manual__" ? manualRepo : repoChoice).trim();
  const repoState = useRepositoriesLoader(open, accountEpoch, rpc);
  const valid = validRepository(repository) && validIdleTimeout(idle);

  const submission = useCreateSubmission({
    rpc,
    disabled,
    valid: valid && machine.length > 0,
    buildPayload: () => ({
      requestId: crypto.randomUUID(),
      repository,
      machine,
      idleTimeoutMinutes: Number(idle),
      ...(ref.trim() ? { ref: ref.trim() } : {}),
      ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
    }),
    onCreated,
    onBusyChange,
  });

  const machineState = useMachinesLoader(open, repository, submission.frozen, rpc);

  useEffect(() => {
    setMachine("");
  }, [repository]);

  const fieldsDisabled = disabled || submission.pending || submission.frozen;
  const readyToSubmit = valid && machineState.machines.some(item => item.name === machine) && !machineState.loading;
  const submitDisabled = disabled || submission.pending || (!submission.frozen && !readyToSubmit);

  return (
    <section hidden={!open} aria-label="Create a Codespace" className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Create a Codespace</h2>
        <Button size="sm" variant="ghost" disabled={submission.pending} onClick={onClose}>
          Close form
        </Button>
      </div>
      <form className="space-y-4" onSubmit={event => { void submission.submit(event); }}>
        <RepositoryField
          id={id}
          repoChoice={repoChoice}
          manualRepo={manualRepo}
          disabled={fieldsDisabled}
          state={repoState}
          onSelectRepo={setRepoChoice}
          onManualChange={setManualRepo}
        />
        <MachineField
          id={id}
          repository={repository}
          machine={machine}
          disabled={fieldsDisabled}
          state={machineState}
          onSelectMachine={setMachine}
        />
        <MetadataFields
          id={id}
          refValue={ref}
          displayName={displayName}
          idle={idle}
          disabled={fieldsDisabled}
          onRefChange={setRef}
          onDisplayNameChange={setDisplayName}
          onIdleChange={setIdle}
        />
        {submission.error !== null ? (
          <CreateErrorBanner error={submission.error} pending={submission.pending} onReset={submission.reset} />
        ) : null}
        <CreateFormFooter pending={submission.pending} frozen={submission.frozen} submitDisabled={submitDisabled} />
      </form>
    </section>
  );
}

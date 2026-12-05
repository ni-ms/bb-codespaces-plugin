import type { MachineExecutor } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createInputSchema, machineNameSchema, repositorySchema, type Codespace, type CodespaceMachine, type CreateInput } from "./contract";
import { AUTH_HELP, CodespacesError, runGh, type CommandOptions, type CommandResult, type CommandRunner } from "./gh-runner";
import { bootstrapFailureDiagnostics, buildRemoteExecCommand, shellQuote, type ExecutorOptions } from "./remote-exec";

export { AUTH_HELP, CodespacesError, runGh, shellQuote, type CommandOptions, type CommandResult, type CommandRunner, type ExecutorOptions };

const BOOTSTRAP_EXEC_TIMEOUT_MS = 10 * 60_000;

const apiCodespace = z.object({
  name: z.string(),
  display_name: z.string().optional(),
  state: z.string(),
  repository: z.object({ full_name: z.string() }),
  machine: z.object({ name: z.string() }).nullable().optional(),
});

const pageSchema = z.object({
  codespaces: z.array(apiCodespace).max(100),
  total_count: z.number().int().nonnegative().optional(),
});

const repositoryListSchema = z.array(z.object({ full_name: repositorySchema })).max(100);
const repositoryIdSchema = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const machineListSchema = z.object({
  machines: z.array(z.object({
    name: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(100),
    display_name: z.string().max(300),
    cpus: z.number().int().positive().max(1024),
    memory_in_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })).max(100),
});

const COMMAND_ERROR_RULES: readonly { pattern: RegExp; message: string }[] = [
  {
    pattern: /codespace.{0,30}scope|scope.{0,30}codespace|HTTP 40[13]|authentication|not logged|gh auth|bad credentials|requires authentication/i,
    message: `GitHub Codespaces access is unavailable. ${AUTH_HELP}`,
  },
  {
    pattern: /HTTP 404|not found/i,
    message: "This Codespace was not found or is inaccessible to the active GitHub account.",
  },
  {
    pattern: /HTTP 409|conflict|pending operation/i,
    message: "GitHub is already changing this Codespace. Wait for its current operation to finish and refresh.",
  },
  {
    pattern: /spending limit|billing/i,
    message: "GitHub rejected this Codespaces operation due to account or organization billing limits.",
  },
  {
    pattern: /HTTP 422|unprocessable/i,
    message: "GitHub rejected this Codespaces change. Check that the Codespace is idle and that the selected machine is allowed by storage, repository, and account policies.",
  },
  {
    pattern: /SSH|sshd|handshake|connection refused/i,
    message: "Could not SSH into the Codespace. Check GitHub connectivity and ensure its dev container includes an SSH server.",
  },
];

export function validateCodespaceName(name: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(name)) {
    throw new CodespacesError("Invalid Codespace name. Select a name returned by bb codespaces list.");
  }
  return name;
}

export function validateMachineName(machine: string): string {
  if (!machineNameSchema.safeParse(machine).success) {
    throw new CodespacesError("Invalid machine type. Select one returned by bb codespaces machine <name>.");
  }
  return machine;
}

function validateRepository(repository: string): string {
  const parsed = repositorySchema.safeParse(repository);
  if (!parsed.success || [".", ".."].includes(repository.split("/")[1]!)) {
    throw new CodespacesError("Choose a valid GitHub repository in owner/repository form.");
  }
  return parsed.data;
}

function normalizeCodespace(item: z.infer<typeof apiCodespace>): Codespace {
  return {
    name: validateCodespaceName(item.name),
    displayName: (item.display_name || item.name).slice(0, 200),
    repository: item.repository.full_name.slice(0, 300),
    state: item.state.slice(0, 100),
    machineName: item.machine?.name.slice(0, 200) ?? "Unknown",
    url: `https://${item.name}.github.dev`,
    hostId: null,
    hostStatus: null,
    hostPhase: null,
  };
}

export function parseCodespaces(raw: string): Codespace[] {
  let parsed: z.infer<typeof pageSchema>;
  try {
    parsed = pageSchema.parse(JSON.parse(raw));
  } catch {
    throw new CodespacesError("GitHub returned an unexpected Codespaces response. Update gh and retry.");
  }
  return parsed.codespaces.map(normalizeCodespace);
}

function commandError(result: CommandResult): CodespacesError {
  const text = result.stderr + result.stdout;
  const matched = COMMAND_ERROR_RULES.find(rule => rule.pattern.test(text));
  return new CodespacesError(
    matched?.message ?? "GitHub could not complete the Codespaces operation. Check GitHub availability, your account permissions, and the Codespace state.",
  );
}

type CheckedRunner = (argv: string[], options?: CommandOptions) => Promise<CommandResult>;

function parseRepositoriesOutput(stdout: string): { repositories: string[]; truncated: boolean } {
  try {
    const rows = repositoryListSchema.parse(JSON.parse(stdout));
    return { repositories: [...new Set(rows.map(row => validateRepository(row.full_name)))], truncated: rows.length === 100 };
  } catch {
    throw new CodespacesError("GitHub returned an unexpected repository list. Update gh and retry.");
  }
}

function parseMachinesOutput(stdout: string): CodespaceMachine[] {
  try {
    const rows = machineListSchema.parse(JSON.parse(stdout));
    return rows.machines.map(machine => ({
      name: machine.name,
      displayName: machine.display_name,
      cpus: machine.cpus,
      memoryBytes: machine.memory_in_bytes,
    }));
  } catch {
    throw new CodespacesError("GitHub returned unexpected Codespaces machine types. Update gh and retry.");
  }
}

async function fetchRepositoryId(checked: CheckedRunner, repository: string, signal?: AbortSignal): Promise<number> {
  const result = await checked(["api", "--hostname", "github.com", `/repos/${repository}`], { signal });
  try {
    return repositoryIdSchema.parse(JSON.parse(result.stdout)).id;
  } catch {
    throw new CodespacesError("GitHub returned an unexpected repository identity. Refresh the repository and retry.");
  }
}

function buildCreatePayload(repositoryId: number, settings: CreateInput) {
  return {
    repository_id: repositoryId,
    machine: settings.machine,
    idle_timeout_minutes: settings.idleTimeoutMinutes,
    multi_repo_permissions_opt_out: true,
    ...(settings.ref ? { ref: settings.ref } : {}),
    ...(settings.displayName ? { display_name: settings.displayName } : {}),
  };
}

function createExecutorForCodespace(run: CommandRunner, name: string, options?: ExecutorOptions): MachineExecutor {
  validateCodespaceName(name);
  return {
    async exec({ command, stdin, timeoutMs, signal, onOutput }) {
      if (!command.length) {
        throw new CodespacesError("Cannot execute an empty remote command.");
      }
      const remoteCommand = buildRemoteExecCommand(command, stdin, options);
      const result = await run(
        ["codespace", "ssh", "--codespace", name, "--", "-T", "-o", "BatchMode=yes", remoteCommand],
        { stdin, timeoutMs: Math.max(timeoutMs, BOOTSTRAP_EXEC_TIMEOUT_MS), signal },
      );
      onOutput(result.exitCode === 0 ? "Remote BB setup command completed.\n" : bootstrapFailureDiagnostics(result));
      return { exitCode: result.exitCode };
    },
  };
}

export function createCodespacesClient(run: CommandRunner = runGh) {
  const checked: CheckedRunner = async (argv, options) => {
    const result = await run(argv, options);
    if (result.exitCode !== 0) {
      throw commandError(result);
    }
    return result;
  };
  const machines = async (repository: string, signal?: AbortSignal): Promise<CodespaceMachine[]> => {
    validateRepository(repository);
    const result = await checked(["api", "--hostname", "github.com", `/repos/${repository}/codespaces/machines`], { signal });
    return parseMachinesOutput(result.stdout);
  };
  return {
    async list(signal?: AbortSignal): Promise<Codespace[]> {
      const items: Codespace[] = [];
      for (let page = 1; page <= 10; page++) {
        const result = await checked(["api", "--hostname", "github.com", `/user/codespaces?per_page=100&page=${page}`], { signal });
        const next = parseCodespaces(result.stdout);
        items.push(...next);
        if (next.length < 100) {
          return items;
        }
      }
      throw new CodespacesError("More than 1,000 Codespaces were returned. Use GitHub to reduce this account's Codespaces before using this plugin.");
    },
    async start(name: string, signal?: AbortSignal): Promise<void> {
      validateCodespaceName(name);
      await checked(["api", "--hostname", "github.com", "--method", "POST", `/user/codespaces/${name}/start`], { signal, timeoutMs: 120_000 });
    },
    async stop(name: string, signal?: AbortSignal): Promise<void> {
      validateCodespaceName(name);
      await checked(["codespace", "stop", "--codespace", name], { signal, timeoutMs: 120_000 });
    },
    async delete(name: string, signal?: AbortSignal): Promise<void> {
      validateCodespaceName(name);
      await checked(["codespace", "delete", "--codespace", name, "--force"], { signal, timeoutMs: 120_000 });
    },
    async codespaceMachines(name: string, signal?: AbortSignal): Promise<CodespaceMachine[]> {
      validateCodespaceName(name);
      const result = await checked(["api", "--hostname", "github.com", `/user/codespaces/${name}/machines`], { signal });
      return parseMachinesOutput(result.stdout);
    },
    async changeMachine(name: string, machine: string, signal?: AbortSignal): Promise<void> {
      validateCodespaceName(name);
      validateMachineName(machine);
      await checked(["codespace", "edit", "--codespace", name, `--machine=${machine}`], { signal, timeoutMs: 120_000 });
    },
    executor: (name: string, options?: ExecutorOptions) => createExecutorForCodespace(run, name, options),
    async repositories(signal?: AbortSignal) {
      const result = await checked(["api", "--hostname", "github.com", "/user/repos?per_page=100&sort=updated&direction=desc"], { signal });
      return parseRepositoriesOutput(result.stdout);
    },
    machines,
    async create(input: CreateInput, signal?: AbortSignal): Promise<Codespace> {
      const parsed = createInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new CodespacesError("Codespace creation settings are invalid. Check the repository, machine, display name, and idle timeout.");
      }
      const settings = parsed.data;
      const repositoryId = await fetchRepositoryId(checked, validateRepository(settings.repository), signal);
      const availableMachines = await machines(settings.repository, signal);
      if (!availableMachines.some(machine => machine.name === settings.machine)) {
        throw new CodespacesError("The selected machine is no longer available for this repository. Reload the machine choices before creating a Codespace.");
      }
      const result = await checked(["api", "--hostname", "github.com", "--method", "POST", "/user/codespaces", "--input", "-"], {
        stdin: JSON.stringify(buildCreatePayload(repositoryId, settings)),
        timeoutMs: 120_000,
        signal,
      });
      try {
        return normalizeCodespace(apiCodespace.parse(JSON.parse(result.stdout)));
      } catch {
        throw new CodespacesError("GitHub accepted the request but returned an unexpected Codespace response. Refresh your inventory before creating another.");
      }
    },
  };
}

export type CodespacesClient = ReturnType<typeof createCodespacesClient>;

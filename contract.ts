import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export { MACHINE_PROVIDER_ID } from "./shared";
export const codespaceNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/);
export const hostStatusSchema = z.enum(["connected", "disconnected"]);
export const hostPhaseSchema = z.enum(["creating", "active", "suspending", "suspended", "resuming", "removing", "destroyed"]);
export const codespaceSchema = z.object({
  name: codespaceNameSchema,
  displayName: z.string(),
  repository: z.string(),
  state: z.string(),
  machineName: z.string(),
  url: z.string().url(),
  hostId: z.string().nullable(),
  hostStatus: hostStatusSchema.nullable(),
  hostPhase: hostPhaseSchema.nullable(),
});
export type Codespace = z.infer<typeof codespaceSchema>;
export type HostStatus = z.infer<typeof hostStatusSchema>;
export type HostPhase = z.infer<typeof hostPhaseSchema>;
export const inventorySchema = z.object({
  codespaces: z.array(codespaceSchema),
  ready: z.boolean(),
  message: z.string().nullable(),
});
export type Inventory = z.infer<typeof inventorySchema>;
export const machineNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
export const repositorySchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_.-]+$/).max(250).refine(value => ![".", ".."].includes(value.split("/")[1]!), "Choose a valid repository name.");
export const createInputSchema = z.object({
  requestId: z.string().uuid(),
  repository: repositorySchema,
  ref: z.string().trim().min(1).max(250).optional(),
  machine: machineNameSchema,
  displayName: z.string().trim().min(1).max(48).optional(),
  idleTimeoutMinutes: z.number().int().min(5).max(240).default(30),
}).strict();
export type CreateInput = z.infer<typeof createInputSchema>;
export const authStateSchema = z.object({
  status: z.enum(["idle", "starting", "pending", "success", "error", "cancelled"]),
  code: z.string().nullable(),
  url: z.string().nullable(),
  message: z.string().nullable(),
});
export type AuthState = z.infer<typeof authStateSchema>;
export const machineSchema = z.object({ name: z.string(), displayName: z.string(), cpus: z.number(), memoryBytes: z.number() });
export type CodespaceMachine = z.infer<typeof machineSchema>;
export const rpcContract = defineRpcContract({
  auth_begin: { input: z.null(), output: authStateSchema },
  auth_status: { input: z.null(), output: authStateSchema },
  auth_cancel: { input: z.null(), output: authStateSchema },
  auth_logout: { input: z.null(), output: authStateSchema },
  repositories: { input: z.null(), output: z.object({ repositories: z.array(z.string()), truncated: z.boolean() }) },
  machines: { input: z.object({ repository: repositorySchema }).strict(), output: z.object({ machines: z.array(machineSchema) }) },
  create: { input: createInputSchema, output: codespaceSchema },
  list: { input: z.null(), output: inventorySchema },
  connect: {
    input: z.object({ name: codespaceNameSchema }).strict(),
    output: z.object({ hostId: z.string() }),
  },
  start: {
    input: z.object({ name: codespaceNameSchema }).strict(),
    output: z.object({ accepted: z.boolean() }),
  },
  reconnect: {
    input: z.object({ name: codespaceNameSchema }).strict(),
    output: z.object({ accepted: z.boolean() }),
  },
  stop: {
    input: z.object({ name: codespaceNameSchema }).strict(),
    output: z.object({ accepted: z.boolean() }),
  },
  delete: {
    input: z.object({ name: codespaceNameSchema }).strict(),
    output: z.object({ accepted: z.boolean() }),
  },
  codespace_machines: {
    input: z.object({ name: codespaceNameSchema }).strict(),
    output: z.object({ machines: z.array(machineSchema) }),
  },
  change_machine: {
    input: z.object({ name: codespaceNameSchema, machine: machineNameSchema }).strict(),
    output: z.object({ accepted: z.boolean() }),
  },
});

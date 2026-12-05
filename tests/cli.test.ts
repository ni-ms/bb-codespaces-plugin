import test from "node:test";
import assert from "node:assert/strict";
import { createCliHandler } from "../cli.ts";
import type { AuthState, Inventory } from "../contract.ts";

const idle: AuthState = { status: "idle", code: null, url: null, message: null };
const auth = {
  begin: () => idle,
  status: () => idle,
  cancel: () => idle,
  logout: async () => idle,
  dispose() {},
};
const actions = {
  connect: async () => ({ hostId: "host_cli" }),
  start: async () => ({ accepted: true }),
  reconnect: async () => ({ accepted: true }),
  stop: async () => ({ accepted: true }),
  delete: async () => ({ accepted: true }),
};
const machines = {
  list: async (name: string) => (name === "edge-space" ? [] : [{ name: "basicLinux32gb", displayName: "", cpus: 2, memoryBytes: 8589934592 }]),
  change: async () => ({ accepted: true }),
};

test("CLI covers successful JSON inventory and fixed fallbacks", async () => {
  const ready: Inventory = { ready: true, message: null, codespaces: [] };
  const readyJson = await createCliHandler(auth, async () => ready, actions, machines)(["list", "--json"]);
  assert.equal(readyJson.exitCode, 0);
  if (!("stdout" in readyJson)) throw new Error("Expected JSON stdout");
  assert.deepEqual(JSON.parse(readyJson.stdout), ready);

  const unavailable: Inventory = { ready: false, message: null, codespaces: [] };
  const missingMessage = await createCliHandler(auth, async () => unavailable, actions, machines)(["list"]);
  assert.deepEqual(missingMessage, { exitCode: 1, stdout: "Could not list Codespaces." });

  const action = await createCliHandler(auth, async () => ready, actions, machines)(["start", "edge-space"]);
  if (!("stdout" in action)) throw new Error("Expected action stdout");
  assert.match(action.stdout, /Codespace operation accepted/);

  const empty = await createCliHandler(auth, async () => ready, actions, machines)(["machine", "edge-space"]);
  assert.deepEqual(empty, { exitCode: 0, stdout: "No machine types are available for this Codespace." });

  const unnamed = await createCliHandler(auth, async () => ready, actions, machines)(["machine", "other-space"]);
  assert.deepEqual(unnamed, { exitCode: 0, stdout: "basicLinux32gb\t2 cores, 8 GB RAM" });

  const changed = await createCliHandler(auth, async () => ready, actions, machines)(["machine", "other-space", "standardLinux32gb", "--json"]);
  assert.deepEqual(changed, { exitCode: 0, stdout: JSON.stringify({ accepted: true }) });

  const missingArg = await createCliHandler(auth, async () => ready, actions, machines)(["machine"]);
  assert.equal(missingArg.exitCode, 1);

  const logout = await createCliHandler(auth, async () => ready, actions, machines)(["auth", "logout"]);
  assert.deepEqual(logout, { exitCode: 0, stdout: "Signed out of GitHub on the BB server." });
});

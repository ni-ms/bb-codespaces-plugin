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

test("CLI covers successful JSON inventory and fixed fallbacks", async () => {
  const ready: Inventory = { ready: true, message: null, codespaces: [] };
  const readyJson = await createCliHandler(auth, async () => ready, actions)(["list", "--json"]);
  assert.equal(readyJson.exitCode, 0);
  if (!("stdout" in readyJson)) throw new Error("Expected JSON stdout");
  assert.deepEqual(JSON.parse(readyJson.stdout), ready);

  const unavailable: Inventory = { ready: false, message: null, codespaces: [] };
  const missingMessage = await createCliHandler(auth, async () => unavailable, actions)(["list"]);
  assert.deepEqual(missingMessage, { exitCode: 1, stdout: "Could not list Codespaces." });

  const action = await createCliHandler(auth, async () => ready, actions)(["start", "edge-space"]);
  if (!("stdout" in action)) throw new Error("Expected action stdout");
  assert.match(action.stdout, /Codespace operation accepted/);

  const logout = await createCliHandler(auth, async () => ready, actions)(["auth", "logout"]);
  assert.deepEqual(logout, { exitCode: 0, stdout: "Signed out of GitHub on the BB server." });
});

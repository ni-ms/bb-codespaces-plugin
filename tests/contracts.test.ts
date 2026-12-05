import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { codespaceNameSchema, rpcContract } from "../contract.ts";

test("Codespace names cannot inject CLI flags, shell fragments, or API paths", () => {
  const rejected = ["", "--all", "-danger", "demo;touch /tmp/unwanted", "demo\nother", "demo/stop", "../other", "$(id)", "demo'", "demo name", "x".repeat(101)];
  for (const name of rejected) assert.equal(codespaceNameSchema.safeParse(name).success, false, name);
  for (const name of ["friendly-space-a1b2", "a", "My-Workspace-123"])
    assert.equal(codespaceNameSchema.safeParse(name).success, true, name);
});

test("mutation contracts reject unexpected configuration and credentials", () => {
  for (const method of ["connect", "start", "stop", "delete", "codespace_machines"] as const) {
    const schema = rpcContract[method].input;
    assert.equal(schema.safeParse({ name: "friendly-space", token: "never-store-this" }).success, false);
    assert.equal(schema.safeParse({ name: "friendly-space" }).success, true);
  }
  const machineInput = rpcContract.change_machine.input;
  assert.equal(machineInput.safeParse({ name: "friendly-space", machine: "basicLinux32gb", token: "never-store-this" }).success, false);
  for (const machine of ["", "--all", "-bad", "a b", "a;b"]) {
    assert.equal(machineInput.safeParse({ name: "friendly-space", machine }).success, false, machine);
  }
  assert.equal(machineInput.safeParse({ name: "friendly-space", machine: "basicLinux32gb" }).success, true);
});

test("plugin imports only the public SDK and declared public packages", () => {
  const scan = experimental_scanPublicSdkOnly(fileURLToPath(new URL("../", import.meta.url)), {
    allow: [/^react(?:-dom)?(?:\/.*)?$/, /^@radix-ui\//, /^class-variance-authority$/, /^clsx$/, /^tailwind-merge$/, /^@\//, /^jsdom$/, /^@testing-library\//],
  });
  assert.deepEqual(scan.privateDependencies, []);
  assert.deepEqual(scan.violations, []);
});

test("creation input bounds compute settings and excludes secrets or unrecognized flags", async () => {
  const { createInputSchema } = await import("../contract.ts");
  const valid = {
    requestId: "1ab516ce-ccad-4f6d-9d0f-e0f5e1d23e55", repository: "owner/repo", machine: "basicLinux32gb",
  };
  assert.equal(createInputSchema.parse(valid).idleTimeoutMinutes, 30);
  for (const input of [
    { ...valid, requestId: "not-a-request-id" },
    { ...valid, repository: "../outside" },
    { ...valid, repository: "owner/repo/../../outside" },
    { ...valid, repository: "owner/repo?override=true" },
    { ...valid, machine: "machine;false" },
    { ...valid, displayName: "x".repeat(49) },
    { ...valid, idleTimeoutMinutes: 0 },
    { ...valid, idleTimeoutMinutes: 241 },
    { ...valid, idleTimeoutMinutes: 30.5 },
    { ...valid, token: "never-save-this" },
    { ...valid, ref: "" },
  ]) assert.equal(createInputSchema.safeParse(input).success, false, JSON.stringify(input));
});

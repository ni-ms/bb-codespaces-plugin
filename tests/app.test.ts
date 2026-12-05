import "./dom.ts";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { CodespaceMachineInputs, CodespacesPage, GitHubSignIn, CreateCodespaceForm } from "../app.tsx";
import { Button } from "../components/ui/button.tsx";
import type { Codespace } from "../contract.ts";
import { formatError } from "../ui/inventory.ts";

const space: Codespace = {
  name: "friendly-space-123",
  displayName: "Plugin development",
  repository: "owner/repo",
  state: "Available",
  machineName: "basicLinux32gb",
  url: "https://friendly-space-123.github.dev",
  hostId: null,
  hostStatus: null,
  hostPhase: null,
};
const inventory = (spaces = [space]) => ({ codespaces: spaces, ready: true, message: null });
const idleAuth = { status: "idle", code: null, url: null, message: null };
const fakeSystemConfig = { primaryHostId: "host_local" };

afterEach(() => cleanup());

test("frontend registers its sidebar and real machine input surface", async () => {
  const app = await loadPluginApp(() => import("../app.tsx"));
  assert.equal(app.navPanels[0]?.id, "codespaces");
});

test("Button supports asChild rendering", async () => {
  const Harness = () => createElement(Button, { asChild: true }, createElement("a", { href: "https://github.com" }, "Go"));
  const slot = renderSlot({ component: Harness }, {});
  assert.equal(slot.getByRole("link", { name: "Go" }).getAttribute("href"), "https://github.com");
});

test("inventory errors and authentication failures show recovery instructions without mutation", async () => {
  const unauthed = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => ({ codespaces: [], ready: false, message: "Missing codespace scope." }) },
  });
  await unauthed.findByText("Missing codespace scope.");
  assert.ok(unauthed.getByRole("button", { name: "Sign in to GitHub" }));
  assert.equal(unauthed.queryByRole("button", { name: "Connect to BB" }), null);
  assert.ok(unauthed.inspection.rpcCalls.every(call => ["list", "auth_status"].includes(call.method)));

  const failed = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => { throw new Error("Server unreachable."); } },
  });
  await failed.findByText(/Could not refresh Codespaces: Server unreachable\./);
});

test("stop requires confirmation and cancel leaves compute unchanged", async () => {
  let stops = 0;
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => inventory(), stop: () => { stops++; return { accepted: true }; } },
  });
  fireEvent.click(await slot.findByRole("button", { name: "Stop…" }));
  assert.equal(stops, 0);
  assert.ok(slot.getByText(/Running agents, terminals/));
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  assert.equal(slot.queryByRole("button", { name: "Confirm stop" }), null);
  assert.equal(stops, 0);
  fireEvent.click(slot.getByRole("button", { name: "Stop…" }));
  fireEvent.click(slot.getByRole("button", { name: "Confirm stop" }));
  await waitFor(() => assert.equal(stops, 1));
  await slot.findByText(/Stop requested for Plugin development/);
});

test("delete requires confirmation and cancel leaves the Codespace unchanged", async () => {
  let deletes = 0;
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => inventory(), delete: () => { deletes++; return { accepted: true }; } },
  });
  fireEvent.click(await slot.findByRole("button", { name: "Delete…" }));
  assert.equal(deletes, 0);
  assert.ok(slot.getByText(/permanently removed from GitHub/));
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  assert.equal(slot.queryByRole("button", { name: "Confirm delete" }), null);
  assert.equal(deletes, 0);
  fireEvent.click(slot.getByRole("button", { name: "Delete…" }));
  fireEvent.click(slot.getByRole("button", { name: "Confirm delete" }));
  await waitFor(() => assert.equal(deletes, 1));
  await slot.findByText(/Delete requested for Plugin development/);
});

test("machine panel loads choices, only enables real changes, and requests the new type", async () => {
  const changes: unknown[] = [];
  const machines = [
    { name: "basicLinux32gb", displayName: "", cpus: 2, memoryBytes: 8589934592 },
    { name: "standardLinux32gb", displayName: "4 cores", cpus: 4, memoryBytes: 17179869184 },
  ];
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => inventory(),
      codespace_machines: () => ({ machines }),
      change_machine: (input: unknown) => { changes.push(input); return { accepted: true }; },
    },
  });
  fireEvent.click(await slot.findByRole("button", { name: "Machine…" }));
  await slot.findByRole("option", { name: /basicLinux32gb · 2 cores, 8 GB RAM \(current\)/ });
  const confirm = slot.getByRole("button", { name: "Change machine" });
  assert.equal((confirm as HTMLButtonElement).disabled, true);
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  assert.equal(slot.queryByRole("button", { name: "Change machine" }), null);

  fireEvent.click(slot.getByRole("button", { name: "Machine…" }));
  await slot.findByRole("option", { name: /standardLinux32gb · 4 cores/ });
  fireEvent.change(slot.getByLabelText("New machine type"), { target: { value: "standardLinux32gb" } });
  fireEvent.click(slot.getByRole("button", { name: "Change machine" }));
  await waitFor(() => assert.deepEqual(changes, [{ name: space.name, machine: "standardLinux32gb" }]));
  await slot.findByText(/Machine type change to standardLinux32gb requested/);
});

test("machine panel shows load errors and opening it closes other confirmations", async () => {
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => inventory(), codespace_machines: () => { throw new Error("No machines for you."); } },
  });
  fireEvent.click(await slot.findByRole("button", { name: "Stop…" }));
  assert.ok(slot.getByRole("button", { name: "Confirm stop" }));
  fireEvent.click(slot.getByRole("button", { name: "Machine…" }));
  assert.equal(slot.queryByRole("button", { name: "Confirm stop" }), null);
  await slot.findByText(/No machines for you/);
  await slot.findByRole("option", { name: "Could not load machine types" });
  cleanup();

  const machines = [
    { name: "basicLinux32gb", displayName: "2 cores", cpus: 2, memoryBytes: 8589934592 },
    { name: "standardLinux32gb", displayName: "4 cores", cpus: 4, memoryBytes: 17179869184 },
  ];
  const emptySlot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => inventory(), codespace_machines: () => ({ machines: [] }) },
  });
  fireEvent.click(await emptySlot.findByRole("button", { name: "Machine…" }));
  await emptySlot.findByRole("option", { name: "No machine types available" });
  assert.equal((emptySlot.getByLabelText("New machine type") as HTMLSelectElement).disabled, true);
  cleanup();

  const missingCurrent = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => inventory([
        { ...space, name: "unknown-machine", displayName: "Unknown machine", machineName: "Unknown" },
        { ...space, name: "blank-machine", displayName: "Blank machine", machineName: "" },
        { ...space, name: "legacy-machine", displayName: "Legacy machine", machineName: "legacyLinux" },
      ]),
      codespace_machines: () => ({ machines }),
    },
  });
  const buttons = await missingCurrent.findAllByRole("button", { name: "Machine…" });
  fireEvent.click(buttons[0]!);
  await missingCurrent.findByRole("option", { name: "Choose a machine type" });
  fireEvent.change(missingCurrent.getByLabelText("New machine type"), { target: { value: "basicLinux32gb" } });
  assert.equal((missingCurrent.getByRole("button", { name: "Change machine" }) as HTMLButtonElement).disabled, false);

  fireEvent.click(buttons[1]!);
  await missingCurrent.findByRole("option", { name: "Choose a machine type" });

  fireEvent.click(buttons[2]!);
  await missingCurrent.findByRole("option", { name: "legacyLinux (current)" });
  cleanup();

  let resolveLate!: (value: { machines: typeof machines }) => void;
  let rejectLate!: (reason: Error) => void;
  let call = 0;
  const lateSlot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => inventory(),
      codespace_machines: () => {
        call++;
        return call === 1
          ? new Promise(resolve => { resolveLate = resolve; })
          : new Promise((_, reject) => { rejectLate = reject; });
      },
    },
  });
  fireEvent.click(await lateSlot.findByRole("button", { name: "Machine…" }));
  fireEvent.click(lateSlot.getByRole("button", { name: "Cancel" }));
  await act(async () => { resolveLate({ machines }); });
  fireEvent.click(lateSlot.getByRole("button", { name: "Machine…" }));
  fireEvent.click(lateSlot.getByRole("button", { name: "Cancel" }));
  await act(async () => { rejectLate(new Error("late failure")); });
  assert.equal(lateSlot.queryByText("late failure"), null);
  cleanup();
});

test("connect, start, reconnect, and resume update state cleanly", async () => {
  let current: Codespace[] = [{ ...space, state: "Shutdown" }];
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => inventory(current),
      connect: () => ({ hostId: "host_test" }),
      start: () => ({ accepted: true }),
      reconnect: () => ({ accepted: true }),
    },
  });
  fireEvent.click(await slot.findByRole("button", { name: "Start" }));
  await slot.findByText(/Start requested for Plugin development/);

  fireEvent.click(slot.getByRole("button", { name: "Connect to BB" }));
  await slot.findByText(/BB machine setup requested \(host_test\)/);

  current = [{ ...space, hostId: "host_linked", hostPhase: "active", hostStatus: "disconnected" }];
  fireEvent.click(slot.getByRole("button", { name: "Refresh Codespaces" }));
  fireEvent.click(await slot.findByRole("button", { name: "Reconnect" }));
  await slot.findByText(/Reconnect requested for Plugin development/);

  current = [{ ...space, hostId: "host_linked", hostPhase: "suspended", hostStatus: "disconnected", state: "Shutdown" }];
  fireEvent.click(slot.getByRole("button", { name: "Refresh Codespaces" }));
  fireEvent.click(await slot.findByRole("button", { name: "Resume" }));
  await slot.findByText(/Reconnect requested for Plugin development/);

  current = [{
    ...space,
    displayName: "",
    machineName: "",
    hostId: "host_other",
    hostPhase: "removing",
    hostStatus: "disconnected",
  }, {
    ...space,
    name: "creating-space",
    hostId: "host_c",
    hostPhase: "creating",
    hostStatus: "disconnected",
  }, {
    ...space,
    name: "pausing-space",
    hostId: "host_p",
    hostPhase: "suspending",
    hostStatus: "disconnected",
  }, {
    ...space,
    name: "starting-space",
    state: "Starting",
    hostId: "host_legacy",
    hostPhase: null,
    hostStatus: "connected",
  }, {
    ...space,
    name: "unknown-phase",
    hostId: "host_u",
    hostPhase: "destroyed",
    hostStatus: null,
  }];
  fireEvent.click(slot.getByRole("button", { name: "Refresh Codespaces" }));
  await slot.findByText(/Removing…/);
  await slot.findByText(/Connecting to BB…/);
  await slot.findByText(/Pausing…/);
  await slot.findByText(/Check connection and setup in Settings/);
  await slot.findByText(/Connected/);
  await slot.findByText("Machine type unavailable");
});

test("terminal opens native remote shell when connected and SSH PTY fallback otherwise", async () => {
  const createdCalls: unknown[] = [];
  const connectedSpace: Codespace = { ...space, hostId: "host_remote", hostPhase: "active", hostStatus: "connected" };
  const connectedSlot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => inventory([connectedSpace]) },
    sdk: {
      terminals: {
        create: (async (args: unknown) => {
          createdCalls.push(args);
          return { id: "term_remote", title: "Codespace · Plugin development" };
        }) as never,
      },
      system: { config: (async () => fakeSystemConfig) as never },
    },
    openTerminal: () => true,
  });
  fireEvent.click(await connectedSlot.findByRole("button", { name: "Terminal" }));
  await waitFor(() => assert.equal(createdCalls.length, 1));
  assert.deepEqual(createdCalls[0], {
    cols: 120,
    rows: 32,
    scope: { kind: "host_path", hostId: "host_remote", cwd: null },
    start: { mode: "shell" },
    title: "Codespace · Plugin development",
  });
  assert.ok(connectedSlot.inspection.navigateCalls.some(c => c.method === "experimental_openTerminal" && c.options.terminalId === "term_remote"));
  cleanup();

  createdCalls.length = 0;
  let started = 0;
  const stoppedUnlinked: Codespace = { ...space, name: "stopped-space", displayName: "", state: "Shutdown" };
  const sshSlot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => inventory([stoppedUnlinked]),
      start: () => { started++; return { accepted: true }; },
    },
    sdk: {
      terminals: {
        create: (async (args: unknown) => {
          createdCalls.push(args);
          return { id: "term_ssh", title: "SSH · stopped-space" };
        }) as never,
      },
      system: { config: (async () => fakeSystemConfig) as never },
    },
    openTerminal: () => false,
  });
  fireEvent.click(await sshSlot.findByRole("button", { name: "Terminal" }));
  await sshSlot.findByText(/Started terminal SSH · stopped-space \(term_ssh\)/);
  assert.equal(started, 1);
  assert.deepEqual(createdCalls[0], {
    cols: 120,
    rows: 32,
    scope: { kind: "host_path", hostId: "host_local", cwd: null },
    start: { mode: "argv", argv: ["gh", "codespace", "ssh", "--codespace", "stopped-space"] },
    title: "SSH · stopped-space",
  });
  cleanup();

  const noPrimarySlot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: { list: () => inventory([space]) },
    sdk: { system: { config: (async () => ({ primaryHostId: null })) as never } },
  });
  fireEvent.click(await noPrimarySlot.findByRole("button", { name: "Terminal" }));
  await noPrimarySlot.findByText(/No local BB host is connected/);
});

test("filter search, ready empty inventory, and action errors behave cleanly", async () => {
  assert.equal(formatError("plain failure"), "plain failure");
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => inventory([space, { ...space, name: "second-space", displayName: "Second" }]),
      connect: () => { throw new Error("Server access is not configured."); },
    },
  });
  fireEvent.change(await slot.findByPlaceholderText("Filter by name or repository"), { target: { value: "does-not-match" } });
  await slot.findByText("No Codespaces match this filter.");
  fireEvent.change(slot.getByPlaceholderText("Filter by name or repository"), { target: { value: "Plugin" } });
  fireEvent.click(await slot.findByRole("button", { name: "Connect to BB" }));
  await slot.findByText("Server access is not configured.");
  await waitFor(() => assert.equal(slot.getByRole("button", { name: "Connect to BB" }).hasAttribute("disabled"), false));
  cleanup();

  const empty = renderSlot({ component: CodespacesPage }, {}, { rpc: { list: () => inventory([]) } });
  await empty.findByText(/No Codespaces found for this GitHub account/);
});

test("machine form blocks submission until valid unlinked Codespace and surfaces failures", async () => {
  const changes: unknown[] = [];
  let listResult = inventory([{ ...space, hostId: "host_1" }, { ...space, name: "free-space", displayName: "Free" }]);
  const slot = renderSlot({ component: CodespaceMachineInputs }, { value: { name: "preselected" }, onChange: next => { changes.push(next); } }, {
    rpc: { list: () => listResult },
  });
  await slot.findByRole("option", { name: /Free/ });
  assert.ok(changes.some(change => (change as { status: string }).status === "blocked"));
  fireEvent.change(slot.getByRole("combobox", { name: "Existing Codespace" }), { target: { value: "free-space" } });
  await waitFor(() => assert.deepEqual(changes.at(-1), { status: "ready", value: { name: "free-space" } }));
  await slot.behavior.emitRealtime("codespaces-changed", {});
  listResult = inventory([]);
  fireEvent.click(slot.getByRole("button", { name: "Refresh Codespaces" }));
  await slot.findByText(/No Codespaces found\. Create one on GitHub/);
  cleanup();

  const authFail = renderSlot({ component: CodespaceMachineInputs }, { value: null, onChange() {} }, {
    rpc: { list: () => ({ codespaces: [], ready: false, message: "Auth needed." }) },
  });
  await authFail.findByText(/Auth needed\./);
  cleanup();

  const errSlot = renderSlot({ component: CodespaceMachineInputs }, { value: null, onChange() {} }, {
    rpc: { list: () => { throw new Error("boom"); } },
  });
  await errSlot.findByText("boom");
});

test("GitHub sign-in covers device flow, polling, errors, and sign-out", async () => {
  let cancels = 0;
  let polls = 0;
  const slot = renderSlot({ component: GitHubSignIn }, { ready: false, disabled: false, onSuccess() {}, onBusyChange() {} }, {
    rpc: {
      auth_status: () => {
        polls++;
        return polls > 1
          ? { status: "pending", code: "WXYZ-1234", url: "https://github.com/login/device", message: "Updated" }
          : idleAuth;
      },
      auth_begin: () => ({ status: "pending", code: "ABCD-EFGH", url: "https://github.com/login/device", message: "Approve on GitHub." }),
      auth_cancel: () => { cancels++; return { ...idleAuth, status: "cancelled", message: "Cancelled." }; },
    },
  });
  fireEvent.click(slot.getByRole("button", { name: "Sign in to GitHub" }));
  await slot.findByText("ABCD-EFGH");
  assert.ok(slot.getByRole("link", { name: "Authorize on GitHub" }).getAttribute("href")?.includes("github.com/login/device"));
  fireEvent.click(slot.getByRole("button", { name: "Cancel sign-in" }));
  await waitFor(() => assert.equal(cancels, 1));
  await slot.findByText("Cancelled.");
  assert.equal(slot.queryByText("ABCD-EFGH"), null);
  cleanup();

  const badBegin = renderSlot({ component: GitHubSignIn }, { ready: false, disabled: false, onSuccess() {}, onBusyChange() {} }, {
    rpc: {
      auth_status: () => idleAuth,
      auth_begin: () => { throw new Error("RPC begin failed"); },
    },
  });
  fireEvent.click(badBegin.getByRole("button", { name: "Sign in to GitHub" }));
  await badBegin.findByText("RPC begin failed");
  cleanup();

  const untrustedUrl = renderSlot({ component: GitHubSignIn }, { ready: false, disabled: false, onSuccess() {}, onBusyChange() {} }, {
    rpc: { auth_status: () => ({ status: "pending", code: "ABCD-EFGH", url: "https://untrusted.example/login", message: "Approve." }) },
  });
  await untrustedUrl.findByText("ABCD-EFGH");
  assert.equal(untrustedUrl.queryByRole("link", { name: "Authorize on GitHub" }), null);
  cleanup();

  let refreshed = 0;
  const logoutSlot = renderSlot({ component: GitHubSignIn }, { ready: true, disabled: false, onSuccess() { refreshed++; }, onBusyChange() {} }, {
    rpc: {
      auth_status: () => ({ ...idleAuth, status: "success", message: "Signed in." }),
      auth_logout: () => ({ ...idleAuth, message: "Signed out of GitHub on the BB server. Refresh the page to update the Codespaces sign-in state." }),
    },
  });
  await logoutSlot.findByText("Signed in.");
  assert.equal(refreshed, 1);
  fireEvent.click(logoutSlot.getByRole("button", { name: "Sign out" }));
  await logoutSlot.findByText(/Signed out of GitHub on the BB server/);
  await waitFor(() => assert.equal(logoutSlot.queryByRole("button", { name: "Sign out" }), null));
});

test("GitHub sign-in polling handles hidden tab and poll failures cleanly", async () => {
  const realHidden = Object.getOwnPropertyDescriptor(document, "hidden");
  Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
  let statusCalls = 0;
  const origSetTimeout = globalThis.setTimeout;
  const callbacks: (() => void)[] = [];
  globalThis.setTimeout = ((fn: () => void) => {
    callbacks.push(fn);
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  try {
    const slot = renderSlot({ component: GitHubSignIn }, { ready: false, disabled: false, onSuccess() {}, onBusyChange() {} }, {
      rpc: {
        auth_status: () => {
          statusCalls++;
          if (statusCalls === 1) return { status: "pending", code: "ABCD-EFGH", url: null, message: "Wait" };
          throw new Error("poll failed");
        },
      },
    });
    await act(async () => {});
    assert.ok(slot.getByText("ABCD-EFGH"));
    await act(async () => { callbacks.shift()?.(); });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    await act(async () => { callbacks.shift()?.(); });
    assert.ok(slot.getByText("poll failed"));
    cleanup();
    await act(async () => { callbacks.shift()?.(); });
  } finally {
    globalThis.setTimeout = origSetTimeout;
    if (realHidden) Object.defineProperty(document, "hidden", realHidden);
    else delete (document as { hidden?: boolean }).hidden;
  }
});

test("creation form covers blank option, manual repo, optional fields, errors, reset, and close", async () => {
  const requests: unknown[] = [];
  let created: Codespace | null = null;
  let closed = 0;
  const slot = renderSlot(
    { component: CreateCodespaceForm },
    { open: true, accountEpoch: 0, disabled: false, onClose() { closed++; }, onBusyChange() {}, onCreated(next) { created = next; } },
    {
      rpc: {
        repositories: () => ({ repositories: Array.from({ length: 100 }, (_, i) => `owner/r${i}`).concat(["github/codespaces-blank"]), truncated: true }),
        machines: input => {
          if ((input as { repository: string }).repository === "bad/repo") {
            throw new Error("Machine lookup failed.");
          }
          return { machines: [{ name: "basicLinux32gb", displayName: "", cpus: 2, memoryBytes: 8 * 1024 ** 3 }] };
        },
        create: input => {
          requests.push(input);
          if (requests.length === 1) throw new Error("Outcome uncertain.");
          return space;
        },
      },
    },
  );
  await slot.findByText(/Showing recent repositories/);
  assert.equal(slot.getAllByRole("option", { name: /codespaces-blank/ }).length, 1);

  fireEvent.change(slot.getByRole("combobox", { name: "Repository" }), { target: { value: "__manual__" } });
  fireEvent.change(slot.getByLabelText("Repository owner/name"), { target: { value: "bad/repo" } });
  await slot.findByText(/Machine lookup failed/);

  fireEvent.change(slot.getByRole("combobox", { name: "Repository" }), { target: { value: "github/codespaces-blank" } });
  await slot.findByRole("option", { name: /basicLinux32gb/ });
  fireEvent.change(slot.getByRole("combobox", { name: "Machine type" }), { target: { value: "basicLinux32gb" } });
  fireEvent.change(slot.getByLabelText(/Branch or ref/), { target: { value: "main" } });
  fireEvent.change(slot.getByLabelText(/Display name/), { target: { value: "Custom" } });
  fireEvent.change(slot.getByLabelText(/Idle timeout/), { target: { value: "45" } });

  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Create Codespace" }));
    fireEvent.submit(slot.container.querySelector("form")!);
  });
  await slot.findByText("Outcome uncertain.");
  assert.equal(slot.getByRole("combobox", { name: "Repository" }).hasAttribute("disabled"), true);

  fireEvent.click(slot.getByRole("button", { name: "Start a different request" }));
  assert.equal(slot.queryByText("Outcome uncertain."), null);
  await waitFor(() => assert.equal(slot.getByRole("button", { name: "Create Codespace" }).hasAttribute("disabled"), false));

  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Create Codespace" })); });
  await waitFor(() => assert.equal(requests.length, 2));
  await waitFor(() => assert.deepEqual(created, space));
  fireEvent.click(slot.getByRole("button", { name: "Close form" }));
  assert.equal(closed, 1);
  cleanup();

  const repoErrSlot = renderSlot(
    { component: CreateCodespaceForm },
    { open: true, accountEpoch: 0, disabled: false, onClose() {}, onBusyChange() {}, onCreated() {} },
    { rpc: { repositories: () => { throw new Error("Repo load error."); } } },
  );
  await repoErrSlot.findByText(/Repo load error/);
});

test("Codespaces page opens create form, shows created banner, dismisses or connects it", async () => {
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => inventory([]),
      repositories: () => ({ repositories: ["owner/repo"], truncated: false }),
      machines: () => ({ machines: [{ name: "basicLinux32gb", displayName: "Basic", cpus: 2, memoryBytes: 8 * 1024 ** 3 }] }),
      create: () => ({ ...space, displayName: "" }),
      connect: () => ({ hostId: "host_created" }),
    },
  });
  fireEvent.click(await slot.findByRole("button", { name: "New Codespace" }));
  fireEvent.click(slot.getByRole("button", { name: "Close form" }));
  fireEvent.click(slot.getByRole("button", { name: "New Codespace" }));
  await slot.findByRole("option", { name: "owner/repo" });
  fireEvent.change(slot.getByRole("combobox", { name: "Repository" }), { target: { value: "owner/repo" } });
  await slot.findByRole("option", { name: /Basic/ });
  fireEvent.change(slot.getByRole("combobox", { name: "Machine type" }), { target: { value: "basicLinux32gb" } });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Create Codespace" })); });
  await slot.findByText("Codespace created");
  fireEvent.click(slot.getByRole("button", { name: "Connect created Codespace to BB" }));
  await slot.findByText(/BB machine setup requested \(host_created\)/);
  fireEvent.click(slot.getByRole("button", { name: "Dismiss" }));
  assert.equal(slot.queryByText("Codespace created"), null);
});

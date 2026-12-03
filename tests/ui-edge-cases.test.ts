import "./dom.ts";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { CodespacesPage, CreateCodespaceForm, GitHubSignIn } from "../app.tsx";
import type { AuthState, Codespace } from "../contract.ts";

const space: Codespace = {
  name: "edge-space",
  displayName: "Edge space",
  repository: "owner/repo",
  state: "Available",
  machineName: "basicLinux32gb",
  url: "https://edge-space.github.dev",
  hostId: null,
  hostStatus: null,
  hostPhase: null,
};
const idleAuth: AuthState = { status: "idle", code: null, url: null, message: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

afterEach(() => cleanup());

test("page ignores concurrent actions while one is already pending", async () => {
  const pending = deferred<{ hostId: string }>();
  let connects = 0;
  const slot = renderSlot({ component: CodespacesPage }, {}, {
    rpc: {
      list: () => ({ ready: true, message: null, codespaces: [space, { ...space, name: "other-space" }] }),
      connect: () => { connects++; return pending.promise; },
    },
  });
  const buttons = await slot.findAllByRole("button", { name: "Connect to BB" });
  await act(async () => {
    buttons[0]!.click();
    buttons[1]!.click();
  });
  assert.equal(connects, 1);
  pending.resolve({ hostId: "host_edge" });
  await slot.findByText(/BB machine setup requested \(host_edge\)/);
});

test("creation submission refuses invalid and externally disabled forms", async () => {
  let creates = 0;
  const rpc = {
    repositories: () => ({ repositories: [], truncated: false }),
    machines: () => ({ machines: [] }),
    create: () => { creates++; return space; },
  };
  const props = {
    open: true,
    accountEpoch: 0,
    onClose() {},
    onCreated() {},
    onBusyChange() {},
  };
  const invalid = renderSlot({ component: CreateCodespaceForm }, { ...props, disabled: false }, { rpc });
  await act(async () => {});
  fireEvent.submit(invalid.container.querySelector("form")!);
  assert.equal(creates, 0);
  cleanup();

  const disabled = renderSlot({ component: CreateCodespaceForm }, { ...props, disabled: true }, { rpc });
  await act(async () => {});
  fireEvent.submit(disabled.container.querySelector("form")!);
  assert.equal(creates, 0);
});

test("auth action ignores a duplicate invoke while the first call is pending", async () => {
  const pending = deferred<AuthState>();
  let begins = 0;
  const slot = renderSlot({ component: GitHubSignIn }, {
    ready: false,
    disabled: false,
    onSuccess() {},
    onBusyChange() {},
  }, {
    rpc: {
      auth_status: () => idleAuth,
      auth_begin: () => { begins++; return pending.promise; },
    },
  });
  const button = await slot.findByRole("button", { name: "Sign in to GitHub" });
  await act(async () => {
    button.click();
    button.click();
  });
  assert.equal(begins, 1);
  pending.resolve(idleAuth);
  await waitFor(() => assert.equal(slot.getByRole("button", { name: "Sign in to GitHub" }).hasAttribute("disabled"), false));
});

test("polling accepts a current successful result", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const callbacks: (() => void)[] = [];
  globalThis.setTimeout = ((fn: () => void) => {
    callbacks.push(fn);
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  let statusCalls = 0;
  let successes = 0;
  try {
    const slot = renderSlot({ component: GitHubSignIn }, {
      ready: false,
      disabled: false,
      onSuccess() { successes++; },
      onBusyChange() {},
    }, {
      rpc: {
        auth_status: () => {
          statusCalls++;
          return statusCalls === 1
            ? { status: "pending", code: "ABCD-EFGH", url: null, message: "Wait" }
            : { status: "success", code: null, url: null, message: "Signed in" };
        },
      },
    });
    await act(async () => {});
    await act(async () => { callbacks.shift()?.(); });
    assert.ok(slot.getByText("Signed in"));
    assert.equal(successes, 1);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("polling ignores a stale result superseded by cancellation", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const callbacks: (() => void)[] = [];
  globalThis.setTimeout = ((fn: () => void) => {
    callbacks.push(fn);
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  const poll = deferred<AuthState>();
  const cancellation = deferred<AuthState>();
  let statusCalls = 0;
  let cancels = 0;
  try {
    const slot = renderSlot({ component: GitHubSignIn }, {
      ready: false,
      disabled: false,
      onSuccess() {},
      onBusyChange() {},
    }, {
      rpc: {
        auth_status: () => {
          statusCalls++;
          return statusCalls === 1
            ? { status: "pending", code: "ABCD-EFGH", url: null, message: "Wait" }
            : poll.promise;
        },
        auth_cancel: () => { cancels++; return cancellation.promise; },
      },
    });
    await act(async () => {});
    await act(async () => { callbacks.shift()?.(); });
    fireEvent.click(slot.getByRole("button", { name: "Cancel sign-in" }));
    poll.resolve({ status: "success", code: null, url: null, message: "Stale success" });
    await act(async () => {});
    assert.equal(cancels, 1);
    assert.ok(slot.getByText("Wait"));
    assert.equal(slot.queryByText("Stale success"), null);
    cancellation.resolve({ ...idleAuth, status: "cancelled", message: "Cancelled" });
    await act(async () => {});
    assert.ok(slot.getByText("Cancelled"));
    await act(async () => { callbacks.shift()?.(); });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("polling ignores a result that arrives after unmount", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const callbacks: (() => void)[] = [];
  globalThis.setTimeout = ((fn: () => void) => {
    callbacks.push(fn);
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  const poll = deferred<AuthState>();
  let statusCalls = 0;
  try {
    const slot = renderSlot({ component: GitHubSignIn }, {
      ready: false,
      disabled: false,
      onSuccess() {},
      onBusyChange() {},
    }, {
      rpc: {
        auth_status: () => {
          statusCalls++;
          return statusCalls === 1
            ? { status: "pending", code: "ABCD-EFGH", url: null, message: "Wait" }
            : poll.promise;
        },
      },
    });
    await act(async () => {});
    await act(async () => { callbacks.shift()?.(); });
    cleanup();
    poll.resolve({ status: "success", code: null, url: null, message: "Late success" });
    await act(async () => {});
    assert.equal(slot.queryByText("Late success"), null);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

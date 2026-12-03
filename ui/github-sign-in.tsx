import { useCallback, useEffect, useRef, useState } from "react";
import { UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import { Button, buttonVariants } from "../components/ui/button";
import { Icon } from "../components/ui/icon";
import type { AuthState, rpcContract } from "../contract";
import { formatError } from "./inventory";

const IDLE_AUTH: AuthState = { status: "idle", code: null, url: null, message: null };
type AuthRpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type AuthMethod = "auth_begin" | "auth_cancel" | "auth_logout";

function isAuthActive(status: AuthState["status"]): boolean {
  return status === "starting" || status === "pending";
}

function startPollingLoop(
  rpc: AuthRpc,
  sequence: React.MutableRefObject<number>,
  accept: (next: AuthState) => void,
): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (fn: () => void) => {
    timer = setTimeout(fn, 2000);
  };
  const tick = async () => {
    if (disposed) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden) {
      schedule(() => {
        void tick();
      });
      return;
    }
    const request = sequence.current;
    try {
      const next = await rpc.call("auth_status");
      if (!disposed && sequence.current === request) {
        accept(next);
      }
    } catch (cause) {
      if (!disposed && sequence.current === request) {
        accept({ status: "error", code: null, url: null, message: formatError(cause) });
      }
    }
    if (!disposed) {
      schedule(() => {
        void tick();
      });
    }
  };
  schedule(() => {
    void tick();
  });
  return () => {
    disposed = true;
    clearTimeout(timer);
  };
}

async function runAuthCall(args: {
  method: AuthMethod;
  rpc: AuthRpc;
  sequence: React.MutableRefObject<number>;
  workingRef: React.MutableRefObject<boolean>;
  setWorking: (value: boolean) => void;
  accept: (next: AuthState) => void;
}): Promise<void> {
  if (args.workingRef.current) {
    return;
  }
  args.workingRef.current = true;
  args.setWorking(true);
  const request = ++args.sequence.current;
  if (args.method === "auth_begin") {
    args.accept({ status: "starting", code: null, url: null, message: "Starting GitHub sign-in…" });
  }
  try {
    const next = await args.rpc.call(args.method);
    if (args.sequence.current === request) {
      args.accept(next);
    }
  } catch (cause) {
    if (args.sequence.current === request) {
      args.accept({ status: "error", code: null, url: null, message: formatError(cause) });
    }
  } finally {
    args.workingRef.current = false;
    args.setWorking(false);
  }
}

function useAuthState(onSuccess: () => void, onBusyChange: (busy: boolean) => void) {
  const rpc = useRpc<typeof rpcContract>();
  const [auth, setAuth] = useState<AuthState>(IDLE_AUTH);
  const [working, setWorking] = useState(false);
  const sequence = useRef(0);
  const workingRef = useRef(false);
  const successRef = useRef(onSuccess);
  const busyRef = useRef(onBusyChange);
  const lastStatus = useRef<AuthState["status"]>("idle");
  successRef.current = onSuccess;
  busyRef.current = onBusyChange;

  const accept = useCallback((next: AuthState) => {
    setAuth(next);
    if (next.status === "success" && lastStatus.current !== "success") {
      successRef.current();
    }
    lastStatus.current = next.status;
  }, []);

  useEffect(() => {
    const request = ++sequence.current;
    rpc.call("auth_status").then(next => {
      if (sequence.current === request) {
        accept(next);
      }
    }, () => {});
    return () => {
      sequence.current += 1;
    };
  }, [rpc, accept]);

  const active = isAuthActive(auth.status);
  useEffect(() => {
    busyRef.current(active || working);
  }, [active, working]);
  useEffect(() => (active ? startPollingLoop(rpc, sequence, accept) : undefined), [active, rpc, accept]);

  const invoke = (method: AuthMethod) =>
    runAuthCall({ method, rpc, sequence, workingRef, setWorking, accept });

  return { auth, active, working, invoke };
}

function DeviceCodeBox({ code, url }: { code: string; url: string | null }) {
  const authorizedUrl = url === "https://github.com/login/device" ? url : null;
  return (
    <div className="space-y-3 rounded-md bg-muted/40 p-3">
      <p>Enter this one-time code on GitHub to approve access:</p>
      <p className="select-all font-mono text-xl font-semibold tracking-widest" aria-label="GitHub authorization code">
        {code}
      </p>
      {authorizedUrl !== null ? (
        <UrlLink href={authorizedUrl} className={buttonVariants({ size: "sm" })}>
          <Icon name="ExternalLink" className="size-3.5" />
          Authorize on GitHub
        </UrlLink>
      ) : null}
      <p className="text-xs text-muted-foreground">Choose the intended account on GitHub. Waiting for your approval…</p>
    </div>
  );
}

function AuthActionButtons({
  active,
  ready,
  disabled,
  working,
  status,
  onInvoke,
}: {
  active: boolean;
  ready: boolean;
  disabled: boolean;
  working: boolean;
  status: AuthState["status"];
  onInvoke: (method: AuthMethod) => void;
}) {
  if (active) {
    return (
      <Button size="sm" variant="outline" disabled={working} onClick={() => onInvoke("auth_cancel")}>
        Cancel sign-in
      </Button>
    );
  }
  return (
    <>
      <Button size="sm" variant={ready ? "outline" : "default"} disabled={disabled || working} onClick={() => onInvoke("auth_begin")}>
        {ready ? "Reauthorize / switch account" : "Sign in to GitHub"}
      </Button>
      {status === "success" ? (
        <Button size="sm" variant="outline" disabled={disabled || working} onClick={() => onInvoke("auth_logout")}>
          Sign out
        </Button>
      ) : null}
    </>
  );
}

export function GitHubSignIn({ ready, disabled, onSuccess, onBusyChange }: {
  ready: boolean;
  disabled: boolean;
  onSuccess: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const { auth, active, working, invoke } = useAuthState(onSuccess, onBusyChange);
  return (
    <section aria-label="GitHub account" className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-medium">{ready ? "GitHub account" : "Sign in to use Codespaces"}</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Authorize the GitHub CLI on your BB server. Your password stays on GitHub.
          </p>
        </div>
        <AuthActionButtons
          active={active}
          ready={ready}
          disabled={disabled}
          working={working}
          status={auth.status}
          onInvoke={method => {
            void invoke(method);
          }}
        />
      </div>
      {auth.message !== null ? (
        <p role={auth.status === "error" ? "alert" : "status"} className={auth.status === "error" ? "text-destructive" : "text-muted-foreground"}>
          {auth.message}
        </p>
      ) : null}
      {active && auth.code !== null ? <DeviceCodeBox code={auth.code} url={auth.url} /> : null}
    </section>
  );
}

// SPDX-License-Identifier: Apache-2.0
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { GROK_PROVIDERS } from "@/lib/auth/providers";

export const Route = createFileRoute("/login")({ component: OperatorLogin });

function OperatorLogin() {
  const [ready, setReady] = useState<boolean | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setReady(null);
    setFailed(new URLSearchParams(window.location.search).has("error"));
    void fetch("/api/auth/operator-entry", {
      credentials: "same-origin", cache: "no-store", redirect: "error",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
    }).then(async response => {
      const data = response.ok ? await response.json() : null;
      if (!abort.signal.aborted) setReady(data?.available === true &&
        data?.authority === "NONE" && data?.productionAuthorization === false);
    }).catch(() => { if (!abort.signal.aborted) setReady(false); });
    return () => abort.abort();
  }, [tick]);

  async function start(providerId: string) {
    if (pending || !ready) return;
    setPending(providerId);
    setFailed(false);
    try {
      const { signIn } = await import("@/lib/auth/client");
      await signIn(providerId, { callbackURL: "/mesh", errorCallbackURL: "/login?error=1" });
    } catch {
      setFailed(true);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="mx-auto max-w-lg px-4 py-10">
      <Card>
        <CardHeader><CardTitle>Operator sign-in</CardTitle></CardHeader>
        <CardBody className="space-y-4">
          <p className="text-sm text-muted">
            Use the account registered for Agent mesh. Signing in does not start a model request.
          </p>
          {failed && <p role="alert" className="text-sm text-deny">Sign-in did not finish. Please try again.</p>}
          {ready === null ? <p role="status">Checking sign-in availability…</p> : ready ? (
            <div className="flex flex-wrap gap-2">
              {GROK_PROVIDERS.map(({ providerId, label }) => (
                <Button key={providerId} disabled={pending !== null} onClick={() => void start(providerId)}>
                  {pending === providerId ? "Connecting…" : "Continue with " + label}
                </Button>
              ))}
            </div>
          ) : (
            <div className="space-y-3">
              <p role="status">Operator sign-in is unavailable on this deployment.</p>
              <Button variant="secondary" onClick={() => setTick(tick + 1)}>Check again</Button>
            </div>
          )}
          <Link to="/mesh" className="inline-block text-sm underline">Return to Agent mesh</Link>
        </CardBody>
      </Card>
    </div>
  );
}

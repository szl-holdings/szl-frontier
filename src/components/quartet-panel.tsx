import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { buildRevision, replay, type Snapshot } from "@/lib/frontier/quartet";

type View = Snapshot | "Loading graph…" | "Graph unavailable. Try again." | "Graph expired. Refresh to continue.";

const PROOF_SHA = "6429a136b7f0bb41346e09cc0897176f20bb2dc5a1c19c4e0fb02d59e00a71d6";

function ConditionalProof() {
  const [source, setSource] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [request, setRequest] = useState(0);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 8_000);
    let active = true;
    async function read() {
      try {
        const res = await fetch("/quartet/proofs/Quartet.lean", {
          signal: controller.signal, cache: "no-store", redirect: "error",
        });
        if (res.status !== 200 || !res.body) throw new Error("Missing proof");
        const reader = res.body.getReader();
        const bytes = new Uint8Array(16384);
        let size = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (size + chunk.value.length > bytes.length) {
            controller.abort();
            throw new Error("Proof too large");
          }
          bytes.set(chunk.value, size);
          size += chunk.value.length;
        }
        const body = bytes.subarray(0, size);
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
        const hex = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
        if (hex !== PROOF_SHA || controller.signal.aborted) throw new Error("Proof mismatch");
        if (active) setSource(new TextDecoder("utf-8", { fatal: true }).decode(body));
      } catch {
        if (active) setFailed(true);
      } finally {
        window.clearTimeout(timer);
        if (active) setPending(false);
      }
    }
    void read();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [request]);

  return (
    <section aria-labelledby="quartet-proof" className="space-y-3 border-t border-border pt-4">
      <h4 id="quartet-proof" className="font-semibold">Conditional induction in Lean</h4>
      <p>The proof assumes six implications and the starting cases D, E and F.
        It establishes the induction step for later dimensions. The geometry and referee decision remain open.</p>
      <a className="text-accent underline" href="https://arxiv.org/pdf/math/0610203v2#page=13">BCHM, pages 13–14</a>
      {source ? (
        <details>
          <summary className="cursor-pointer">Source hash matched · View Lean proof</summary>
          <p className="my-2 break-all font-mono text-xs">{PROOF_SHA}</p>
          <pre tabIndex={0} aria-label="Lean source" className="max-h-80 overflow-auto rounded-md bg-bg-elevated p-3 text-xs">{source}</pre>
        </details>
      ) : (
        <div className="space-y-2">
          {failed && <p role="alert">Proof unavailable or changed. Review remains open.</p>}
          <Button type="button" variant="secondary" size="sm" disabled={pending}
            onClick={() => {
              setFailed(false);
              setPending(true);
              setRequest(n => n + 1);
            }}>
            {pending ? "Checking source…" : failed ? "Retry proof" : "Check proof source"}
          </Button>
        </div>
      )}
    </section>
  );
}

export function QuartetPanel() {
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View>("Loading graph…");
  const [selected, setSelected] = useState("bchm");

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    let active = true;
    let expiry: number | undefined;

    async function load() {
      try {
        const response = await fetch("/api/quartet", {
          signal: controller.signal, cache: "no-store", redirect: "error",
        });
        if (!response.ok) throw new Error("Graph unavailable");
        const data = await replay(await response.json(), buildRevision(), Date.now());
        if (!active) return;
        setView(data);
        expiry = window.setTimeout(() => setView("Graph expired. Refresh to continue."), data.expiresAt - Date.now());
      } catch {
        if (active) setView("Graph unavailable. Try again.");
      } finally {
        window.clearTimeout(timeout);
      }
    }
    void load();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timeout);
      window.clearTimeout(expiry);
    };
  }, [attempt]);

  const data = typeof view === "string" ? null : view;
  const graph = data?.graph;
  const labels = new Map<string, string>();
  for (const node of graph?.nodes ?? []) labels.set(node.id, node.label);
  for (const role of graph?.quartet ?? []) labels.set(role.id, role.name);
  const inputs = graph?.edges.filter(([, target]) => target === selected).map(([id]) => id) ?? [];
  const dependencies = graph?.nodes.filter(node => inputs.includes(node.id)).map(node => node.label);
  const roles = graph?.quartet.filter(role => inputs.includes(role.id));
  const downstream = graph?.edges.filter(([source]) => source === selected).map(([, id]) => labels.get(id));
  const loading = view === "Loading graph…";

  return (
    <section id="quartet" aria-labelledby="quartet-title" className="scroll-mt-24">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle id="quartet-title">Quartet dependency graph</CardTitle>
            <Badge tone="pending">Proposal · Hold</Badge>
          </div>
          <CardDescription>Inspect proposed work and its dependencies. This view cannot dispatch agents or approve a release.</CardDescription>
        </CardHeader>
        <CardBody className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="status" className="text-sm text-muted">
              {typeof view === "string" ? view : view.receipt
                ? "Source matched at " + new Date(view.checkedAt).toISOString().slice(11, 19) + " UTC · " + view.receipt.source_revision.slice(0, 12)
                : "Local preview · No source receipt"}
            </p>
            <Button type="button" variant="secondary" size="sm" aria-disabled={loading}
              onClick={() => {
                if (loading) return;
                setView("Loading graph…");
                setAttempt((n) => n + 1);
              }}>
              {view === "Graph unavailable. Try again." ? "Retry graph" : "Refresh graph"}
            </Button>
          </div>
          {graph && (
            <>
              <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
                {graph.quartet.map((role) => (
                  <div key={role.id}>
                    <dt className="font-semibold">{role.name}</dt>
                    <dd className="mt-1 text-muted">{role.responsibility}</dd>
                  </div>
                ))}
              </dl>
              <div className="grid gap-5 md:grid-cols-2">
                <div role="group" aria-label="Graph nodes" className="grid min-w-0 gap-1">
                  {graph.nodes.map((node) => (
                    <Button key={node.id} type="button" size="sm"
                      className="h-auto w-full min-w-0 justify-between whitespace-normal break-words text-left"
                      variant={selected === node.id ? "secondary" : "ghost"}
                      aria-pressed={selected === node.id} aria-controls="quartet-detail"
                      onClick={() => setSelected(node.id)}>
                      {node.label}
                      <span className="font-normal text-muted">{node.status}</span>
                    </Button>
                  ))}
                </div>
                <div id="quartet-detail" aria-live="polite" className="min-w-0 space-y-4 rounded-lg bg-bg p-5 text-sm">
                  <h3 className="font-semibold">{labels.get(selected)}</h3>
                  {roles?.map(role => <p key={role.id}>Assigned role · {role.name}</p>)}
                  <p>Graph prerequisites</p>
                  <ul className="list-disc space-y-2 pl-5 text-muted">
                    {dependencies?.length ? dependencies.map((label) => <li key={label}>{label}</li>) : <li>No incoming node dependencies</li>}
                  </ul>
                  <p>Feeds into</p>
                  <ul className="list-disc space-y-2 pl-5 text-muted">
                    {downstream?.length ? downstream.map((label) => <li key={label}>{label}</li>) : <li>Final step</li>}
                  </ul>
                  {selected === "bchm" && data?.receipt && <ConditionalProof />}
                </div>
              </div>
              <details className="text-sm">
                <summary className="cursor-pointer py-3">Required checks before promotion</summary>
                <ul className="list-disc space-y-1 pl-5 text-muted">
                  {graph.promotion_gates.map((gate) => <li key={gate}>{gate.replaceAll("_", " ")}</li>)}
                </ul>
              </details>
            </>
          )}
        </CardBody>
      </Card>
    </section>
  );
}

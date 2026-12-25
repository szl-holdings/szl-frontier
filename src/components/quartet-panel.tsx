import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { buildRevision, replay, type Snapshot } from "@/lib/frontier/quartet";

type View = Snapshot | "Loading graph…" | "Graph unavailable. Try again." | "Graph expired. Refresh to continue.";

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
  const dependencies = graph?.edges.filter(([, target]) => target === selected).map(([id]) => labels.get(id));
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
                <div role="group" aria-label="Graph nodes" className="grid gap-1">
                  {graph.nodes.map((node) => (
                    <Button key={node.id} type="button" size="sm"
                      className="h-auto w-full justify-between whitespace-normal text-left"
                      variant={selected === node.id ? "secondary" : "ghost"}
                      aria-pressed={selected === node.id} aria-controls="quartet-detail"
                      onClick={() => setSelected(node.id)}>
                      {node.label}
                      <span className="font-normal text-muted">{node.status}</span>
                    </Button>
                  ))}
                </div>
                <div id="quartet-detail" aria-live="polite" className="space-y-4 rounded-lg bg-bg p-5 text-sm">
                  <h3 className="font-semibold">{labels.get(selected)}</h3>
                  <p>Depends on</p>
                  <ul className="list-disc space-y-2 pl-5 text-muted">
                    {dependencies?.length ? dependencies.map((label) => <li key={label}>{label}</li>) : <li>No prerequisites</li>}
                  </ul>
                  <p>Feeds into</p>
                  <ul className="list-disc space-y-2 pl-5 text-muted">
                    {downstream?.length ? downstream.map((label) => <li key={label}>{label}</li>) : <li>Final step</li>}
                  </ul>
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

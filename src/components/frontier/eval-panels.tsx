import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { programSummary } from "@/lib/frontier/codex-program";
import { observeEstate } from "@/lib/frontier/estate-observe";
import { mintMembershipIdentityPin } from "@/lib/frontier/estate-pin";
import { HEAD_FRESH_MS, SOURCE, checkedSourceSnapshot, healthPayload, readyPayload, sourcePayload } from "@/lib/frontier/source";
import { composeTriad, spaceTriadContract } from "@/lib/frontier/triad";
import { threadAuditContract } from "@/lib/frontier/thread-audit";
import { WORKSTREAMS, workstreamSummary } from "@/lib/frontier/workstreams";

export function HoldStrip({ optedIn, onOptedIn }: { optedIn: boolean; onOptedIn: (next: boolean) => void }) {
  const summary = workstreamSummary();
  return (
    <section className="space-y-3" aria-label="Production disposition">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        <Stat k="Software" v="OPERATIONAL" h="health + readiness contracts" />
        <Stat k="Production effects" v="HOLD" h="automatic promotion false" />
        <Stat k="Inspected head" v={SOURCE.reconciledHead.slice(0, 8)} h={`${SOURCE.reconciledHeadClass} · ${SOURCE.reconciledAt}`} />
        <Stat k="Workstreams" v={`${summary.selectedForRelease}/${summary.total}`} h="selected for eval, not production" />
        <Stat k="Λ" v="Conjecture 1" h="never a theorem" />
      </div>
      <label className="flex flex-col gap-2 rounded-xl bg-bg-elevated px-5 py-4 shadow-[inset_0_0_0_1px_var(--color-border)] sm:flex-row sm:items-center sm:justify-between">
        <span>
          <span className="text-[10px] font-medium uppercase tracking-[0.16em] text-subtle">Optional evaluation</span>
          <span className="mt-1 block text-sm text-muted">
            {optedIn
              ? "THIS_ORGAN lanes may compose and pin. Production stays HOLD. HANDOFF stays with the named owner."
              : "Off. Triad compose and membership pin stay contract-only."}
          </span>
        </span>
        <span className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-4 accent-accent"
            checked={optedIn}
            onChange={(e) => onOptedIn(e.target.checked)}
          />
          {optedIn ? "Admitted · HOLD" : "Off · contract only"}
        </span>
      </label>
    </section>
  );
}

export function TriadPanel({ optedIn }: { optedIn: boolean }) {
  const [busy, setBusy] = useState(false);
  const [doc, setDoc] = useState<Awaited<ReturnType<typeof composeTriad>> | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setBusy(true);
    setError(null);
    try {
      setDoc(await composeTriad({ catalogLoaded: WORKSTREAMS.length === 34, engineHydratable: true }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "UNAVAILABLE");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm leading-relaxed text-muted">
          health ≠ ready ≠ source. Health means the process is up. Ready means the operational software plane can hydrate.
          Production effects remain held and envelope authority stays NONE.
        </p>
        <Button disabled={busy || !optedIn} onClick={() => void load()}>
          {busy ? "Composing…" : !optedIn ? "Opt in to compose" : doc ? "Recompose triad" : "Compose triad"}
        </Button>
      </div>
      {error ? <p className="text-sm text-deny">Triad failed closed: {error}</p> : null}
      <div className="grid gap-2 sm:grid-cols-3">
        <Stat k="Health schema" v={healthPayload().schema.replace("szl.frontier.", "")} h="not readiness" />
        <Stat k="Ready schema" v={readyPayload({ catalogLoaded: true, engineHydratable: true }).schema.replace("szl.frontier.", "")} h="productionReady=false" />
        <Stat k="Source schema" v={sourcePayload().schema.replace("szl.frontier.", "")} h={`files_read=${sourcePayload().sourceContentFilesRead ?? 0}`} />
      </div>
      <p className="text-xs text-muted">
        Space triad contract lists {spaceTriadContract().surfaces.length} surfaces. runtimeVerified=false on every row.
        {!optedIn ? " Optional evaluation is off." : ""}
      </p>
      {doc ? (
        <Card>
          <CardHeader>
            <CardTitle>Sealed envelopes</CardTitle>
          </CardHeader>
          <CardBody className="space-y-2 text-sm">
            <Row k="Health digest" v={doc.envelopes.health.digestSha256.slice(0, 16)} />
            <Row k="Ready digest" v={doc.envelopes.ready.digestSha256.slice(0, 16)} />
            <Row k="Source digest" v={doc.envelopes.source.digestSha256.slice(0, 16)} />
            <Row k="Authority" v={doc.envelopes.health.authority} />
            <Row k="Spaces in contract" v={String(doc.spaces.surfaces.length)} />
            <p className="text-xs text-muted">{doc.spaces.note}</p>
          </CardBody>
        </Card>
      ) : (
        <p className="text-sm text-muted">Compose to seal three SOFTWARE envelopes. Presence is not authority.</p>
      )}
    </div>
  );
}

export function PinPanel({ optedIn }: { optedIn: boolean }) {
  const [busy, setBusy] = useState(false);
  const [digest, setDigest] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [counts, setCounts] = useState<string>("");

  async function mint() {
    setBusy(true);
    setError(null);
    try {
      const estate = await observeEstate();
      const pin = await mintMembershipIdentityPin([
        { family: "github", status: estate.github.status, ids: estate.github.items.map((row) => row.id) },
        { family: "models", status: estate.huggingface.models.status, ids: estate.huggingface.models.items.map((row) => row.id) },
        { family: "datasets", status: estate.huggingface.datasets.status, ids: estate.huggingface.datasets.items.map((row) => row.id) },
        { family: "spaces", status: estate.huggingface.spaces.status, ids: estate.huggingface.spaces.items.map((row) => row.id) },
        { family: "kernels", status: estate.huggingface.kernels.status, ids: estate.huggingface.kernels.items.map((row) => row.id) },
      ]);
      setDigest(pin.digestSha256);
      setCounts(
        pin.families
          .map((family) => `${family.family}=${family.count === null ? "UNKNOWN" : family.count}`)
          .join(" · "),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "UNAVAILABLE");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm leading-relaxed text-muted">
          Membership identity pin of public ids. Not a tree hash. Not a file audit. HEAD_SHA_PIN is refused without revisions.
        </p>
        <Button disabled={busy || !optedIn} onClick={() => void mint()}>
          {busy ? "Pinning…" : !optedIn ? "Opt in to mint" : digest ? "Remint pin" : "Mint membership pin"}
        </Button>
      </div>
      {error ? <p className="text-sm text-deny">Pin failed closed: {error}</p> : null}
      <Stat k="Membership pin" v={digest ? digest.slice(0, 16) : "UNMINTED"} h={counts || "file_audit_complete=false"} />
      <Button variant="secondary" asChild>
        <a href="/api/pin">GET /api/pin</a>
      </Button>
    </div>
  );
}

export function CodexPanel({ optedIn }: { optedIn: boolean }) {
  const summary = programSummary();
  const mine = summary.lanes.filter((lane) => lane.scope === "THIS_ORGAN");
  const handoff = summary.lanes.filter((lane) => lane.scope === "HANDOFF");

  function download() {
    const blob = new Blob([JSON.stringify(summary, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "szl-frontier-codex-upgrade-program.json";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Stat k="Lanes" v={String(summary.total)} h="26 locked" />
        <Stat k="This organ" v={String(summary.thisOrgan)} h="evaluation only" />
        <Stat k="Handoff" v={String(summary.handoff)} h="existing owners" />
        <Stat k="Promotion" v={summary.promotionEffect} h="HOLD cannot lift" />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={download}>Export program JSON</Button>
        <Button variant="secondary" asChild>
          <a href="/api/codex">GET /api/codex</a>
        </Button>
        <Button variant="secondary" asChild>
          <a href="/frontier/codex-upgrade-program.v1.json">Public contract</a>
        </Button>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>THIS_ORGAN</CardTitle>
        </CardHeader>
        <CardBody>
          <EstateTable
            heads={["Lane", "Title", "Forbidden"]}
            rows={mine.map((lane) => [lane.id, lane.title, lane.forbidden])}
            empty="No this-organ lanes."
          />
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>HANDOFF</CardTitle>
        </CardHeader>
        <CardBody>
          <EstateTable
            heads={["Lane", "Title", "Owners"]}
            rows={handoff.map((lane) => [lane.id, lane.title, lane.owners.join(", ")])}
            empty="No handoff lanes."
          />
        </CardBody>
      </Card>
      <p className="text-xs text-muted">{summary.note} Optional evaluation {optedIn ? "admitted for THIS_ORGAN" : "off"}. Promotion cannot lift HOLD.</p>
    </div>
  );
}

export function ThreadAuditPanel() {
  const doc = threadAuditContract();
  const [attempt, setAttempt] = useState(0);
  const [observation, setObservation] = useState<{
    attempt: number;
    source: ReturnType<typeof checkedSourceSnapshot>;
    expired?: boolean;
  } | null>(null);
  const busy = observation?.attempt !== attempt;
  const source = busy ? null : observation?.source;
  useEffect(() => {
    const controller = new AbortController();
    let mounted = true;
    const started = performance.now();
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => controller.abort(), 8_000);
    async function load() {
      const response = await fetch("/api/source", {
        cache: "no-store", mode: "same-origin", credentials: "same-origin",
        redirect: "error", signal: controller.signal,
      });
      if (response.status !== 200 || response.redirected ||
          response.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return null;
      return checkedSourceSnapshot(await response.json());
    }
    void load().catch(() => null).then((result) => {
      clearTimeout(timer);
      if (!mounted) return;
      // Both timestamps use the server clock. Subtract the whole round trip
      // conservatively so a slow response cannot extend a cached comparison.
      if (result?.liveGitHubHeadObservedAt) {
        const age = Date.parse(result.checkedAt) - Date.parse(result.liveGitHubHeadObservedAt);
        const remaining = HEAD_FRESH_MS - age - (performance.now() - started);
        const expire = () => setObservation({ attempt, source: null, expired: true });
        if (remaining <= 0) return expire();
        expiry = setTimeout(expire, remaining);
      }
      setObservation({ attempt, source: result });
    });
    return () => {
      mounted = false;
      clearTimeout(timer);
      clearTimeout(expiry);
      controller.abort();
    };
  }, [attempt]);
  const missing = busy ? "Checking…" : "Unavailable";
  return (
    <div className="space-y-4">
      <section aria-label="Deployment comparison" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-semibold">Deployment comparison</h2>
            <p className="text-sm text-muted" role="status">
              {busy ? "Checking source revisions…" : observation?.expired ? "Comparison expired. Refresh source." :
                !source ? "Source check failed. Try again." :
                source.releasePinMatch === "MATCH" ? "Build, deployment and GitHub main match." :
                source.releasePinMatch === "DRIFT" && source.headMatch !== "DRIFT" ? "The compiled build differs from the observed source." :
                source.headMatch === "MATCH" ? "Deployment matches GitHub main." :
                source.headMatch === "DRIFT" ? "Deployment differs from GitHub main." :
                "Both revisions are needed to compare."}
            </p>
          </div>
          <Button variant="secondary" disabled={busy} onClick={() => setAttempt((n) => n + 1)}>
            Refresh source
          </Button>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <Stat k="Deployment" v={source?.deploymentSourceRevision?.slice(0, 10) ?? missing}
            h={source?.deploymentSourceBound ? "Bound to deployment.json" : "Awaiting source evidence"} />
          <Stat k="GitHub main" v={source?.liveGitHubHead?.slice(0, 10) ?? missing}
            h={source?.liveGitHubHeadObservedAt ?? "No observation yet"} />
          <Stat k="Release pin" v={source?.buildPin?.slice(0, 10) ?? missing}
            h={source ? `Build check · ${source.releasePinMatch}` : "Awaiting build evidence"} />
          <Stat k="Production" v="HOLD" h="Runtime verification required" />
        </div>
        <p className="text-xs text-muted">
          {source && <>Checked {source.checkedAt}. </>}
          GitHub observations expire after 90 seconds.{" "}
          <span>Historical inspection pin {SOURCE.reconciledHead.slice(0, 10)} · {SOURCE.reconciledHeadClass}.</span>{" "}
          <a className="underline" href="/api/source">Open source evidence</a>
        </p>
      </section>
      <Card>
        <CardHeader>
          <CardTitle>Recorded audit gaps · T01–T10</CardTitle>
        </CardHeader>
        <CardBody>
          <EstateTable
            heads={["Gap", "State", "Item"]}
            rows={doc.gaps.map((row) => [row.id, row.encoded, row.item])}
            empty="No gaps."
          />
        </CardBody>
      </Card>
      <p className="text-xs text-muted">
        Census is membership only: GH {doc.census.githubRepos} / models {doc.census.hfModels} / datasets {doc.census.hfDatasets} / spaces {doc.census.hfSpaces} / kernels {doc.census.hfKernels}.
        files_read={doc.census.filesRead}. fileAuditComplete=false. <a className="underline" href="/api/thread-audit">/api/thread-audit</a>
      </p>
    </div>
  );
}

function Stat({ k, v, h }: { k: string; v: string; h: string }) {
  return (
    <div className="rounded-xl bg-bg-elevated px-5 py-4 shadow-[inset_0_0_0_1px_var(--color-border)]">
      <div className="text-[10px] font-medium uppercase tracking-[0.16em] text-subtle">{k}</div>
      <div className="mt-2 font-mono text-xl tabular tracking-tight">{v}</div>
      <div className="mt-1 text-xs text-muted">{h}</div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted">{k}</span>
      <span className="font-mono text-xs">{v}</span>
    </div>
  );
}

function EstateTable({
  heads,
  rows,
  empty,
}: {
  heads: string[];
  rows: string[][];
  empty: string;
}) {
  if (!rows.length) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <div role="region" aria-label={`${heads.join(" / ")} table`} tabIndex={0} className="frontier-scroll-region overflow-x-auto">
      <table className="w-full min-w-[480px] text-left text-sm">
        <thead>
          <tr className="text-[10px] uppercase tracking-[0.14em] text-subtle">
            {heads.map((h) => (
              <th key={h} scope="col" className="py-2 pr-4 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, 40).map((r) => (
            <tr key={r.join("|")} className="border-t border-border">
              {r.map((c, i) => (
                <td key={i} className={`py-2 pr-4 ${i === 0 ? "font-mono text-xs" : "text-muted"}`}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

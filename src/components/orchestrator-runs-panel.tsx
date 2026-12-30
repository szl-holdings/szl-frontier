import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/input";
import { formatAgo } from "@/lib/utils";
import {
  isActiveState,
  readRunEnvelope,
  refusalMessage,
  reviewBadge,
  sameSnapshot,
  pollDelay,
  evidenceLabel,
  stageTotals,
  stageUsage,
  totalTokens,
  stepNote,
  type RunDetail,
  type RunEnvelope,
  type RunSummary,
} from "@/lib/frontier/orchestrator/run-view";

const RUNS_URL = "/api/orchestrator/runs";
const MAX_TASK_CHARS = 4_000;

type Reply = { ok: true; data: RunEnvelope } | { ok: false; message: string; status: number; code?: string };

async function call(url: string, init: RequestInit = {}): Promise<Reply> {
  try {
    const response = await fetch(url, {
      ...init,
      headers: { accept: "application/json", ...init.headers },
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
    const data = readRunEnvelope(await response.json().catch(() => null));
    if (!response.ok || !data) {
      return {
        ok: false,
        status: response.status,
        code: data?.error,
        message: data
          ? refusalMessage(response.status, data.error)
          : "The server reply was not recognised, so it was not shown.",
      };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0, message: "The orchestrator could not be reached." };
  }
}

export function OrchestratorRunsPanel() {
  const [task, setTask] = useState("");
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<{ message: string; action: string | null } | null>(null);
  const [canStart, setCanStart] = useState<boolean | null>(null);
  const scope = useRef<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const submission = useRef<{ task: string; id: string } | null>(null);
  const [pending, setPending] = useState(false);
  // Bumping `tick` asks for a fresh read; the effect below is the only reader.
  const [tick, setTick] = useState(0);
  const reload = () => setTick((n) => n + 1);

  const [readError, setReadError] = useState<string | null>(null);
  function revoke(message: string, status?: number, code?: string) {
    scope.current = null;
    setDetailError(null);
    const action = status === 401 ? "Operator sign-in"
      : status === 403 && code === "NOT_OPERATOR" ? "Use another account" : null;
    setBlocked({ message, action });
    setCanStart(null);
    setTask("");
    submission.current = null;
    setNotice(null);
    setReadError(null);
    setOpenId(null);
    setDetail(null);
    setRuns([]);
  }

  useEffect(() => {
    if (blocked) return;
    let active = true;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    function pause() {
      controller?.abort();
      if (timer !== undefined) clearTimeout(timer);
    }
    function scheduleRead(delay: number | null) {
      if (active && !document.hidden && delay !== null) timer = setTimeout(load, delay);
    }
    function unavailable(message: string, status: number, onlyDetail = false, code?: string) {
      setDetail(null);
      if (status === 401 || status === 403) {
        revoke(message, status, code);
        return;
      }
      if (onlyDetail) setDetailError(message);
      else {
        setCanStart(null);
        setRuns([]);
        setReadError(message);
      }
      scheduleRead(pollDelay(++failures, false));
    }
    async function load() {
      if (!active || document.hidden) return;
      pause();
      controller = new AbortController();
      const { signal } = controller;
      const list = await call(RUNS_URL, { signal });
      if (!active || signal.aborted) return;
      if (!list.ok) return unavailable(list.message, list.status, false, list.code);
      if (!Array.isArray(list.data.runs) || !list.data.scope) return unavailable("Run list unavailable.", 0);
      if (scope.current && scope.current !== list.data.scope) {
        revoke("Your signed-in account changed. Refresh to load your runs.");
        return;
      }
      scope.current = list.data.scope;
      setReadError(null);
      const rows = list.data.runs;
      setBlocked(null);
      setCanStart(list.data.canStart === true);
      setRuns(rows);
      const row = rows.find((run) => run.id === openId);
      if (row && openId) {
        const one = await call(`${RUNS_URL}/${encodeURIComponent(openId)}`, { signal });
        if (!active || signal.aborted) return;
        if (!one.ok) {
          if (one.status === 404) {
            setDetail(null);
            setOpenId(null);
            setNotice(one.message);
            return;
          }
          return unavailable(one.message, one.status, true, one.code);
        }
        const next = one.data.run ?? null;
        if (!sameSnapshot(row, next)) return unavailable("Run changed. Refreshing details.", 0, true);
        setDetail(next);
      } else {
        setDetail(null);
        if (openId) setOpenId(null);
      }
      failures = 0;
      setDetailError(null);
      scheduleRead(pollDelay(0, rows.some((run) => isActiveState(run.state))));
    }
    function visibilityChanged() {
      pause();
      if (document.hidden) {
        setDetail(null);
        setRuns([]);
        setCanStart(null);
      } else {
        void load();
      }
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    void load();
    return () => {
      active = false;
      pause();
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [blocked, openId, tick]);

  async function submit() {
    if (!canStart || !scope.current) return;
    if (submission.current?.task !== task) submission.current = { task, id: crypto.randomUUID() };
    setPending(true);
    setNotice(null);
    const created = await call(RUNS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task, scope: scope.current, requestId: submission.current.id }),
    });
    setPending(false);
    if (!created.ok && (created.status === 401 || created.status === 403)) return revoke(created.message, created.status, created.code);
    if (!created.ok || !created.data.run) {
      setCanStart(null);
      setNotice(created.ok ? "Run not confirmed. Retry with the same task." : created.message);
      reload();
      return;
    }
    submission.current = null;
    setTask("");
    reload();
  }

  async function cancel(id: string) {
    const cancelled = await call(`${RUNS_URL}/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!cancelled.ok && (cancelled.status === 401 || cancelled.status === 403)) return revoke(cancelled.message, cancelled.status, cancelled.code);
    if (!cancelled.ok) setNotice(cancelled.message);
    reload();
  }

  async function leave() {
    setPending(true);
    try {
      const { signOut } = await import("@/lib/auth/client");
      await signOut("/mesh");
    } catch {
      setNotice("Sign-out was not confirmed. Please try again.");
    } finally {
      setPending(false);
    }
  }

  function toggle(id: string) {
    setDetailError(null);
    setDetail(null);
    setOpenId((current) => (current === id ? null : id));
  }

  const tooLong = task.length > MAX_TASK_CHARS;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Orchestrator runs</CardTitle>
        <CardDescription>
          Kimi drafts a plan and code proposals. Nemotron reviews them independently.
          Reviews are advisory. This panel cannot execute or deploy code.
        </CardDescription>
      </CardHeader>
      <CardBody className="space-y-4">
        <Button size="sm" variant="secondary" onClick={() => { setBlocked(null); reload(); }}>
          Refresh runs
        </Button>
        {!blocked && canStart !== null && (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => void leave()}>
            Sign out
          </Button>
        )}
        {blocked ? (
          <div className="space-y-3">
            <p role="status" className="text-sm text-muted">{blocked.message}</p>
            {blocked.action && (
              <Button size="sm" asChild><a href="/login">{blocked.action}</a></Button>
            )}
          </div>
        ) : (
          <>
            <div className="space-y-2">
              {canStart === false && <p role="status" className="text-sm text-muted">
                Model requests are disabled. Existing runs remain available below.
              </p>}
              <label htmlFor="orchestrator-task" className="text-sm font-medium">
                Task
              </label>
              <Textarea
                id="orchestrator-task"
                disabled={pending}
                value={task}
                onChange={(event) => setTask(event.target.value)}
                placeholder="Describe what you want planned and reviewed"
                aria-describedby="orchestrator-task-count"
              />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span
                  id="orchestrator-task-count"
                  className={`font-mono text-[11px] ${tooLong ? "text-deny" : "text-subtle"}`}
                >
                  {task.length.toLocaleString("en-US")} / 4,000
                </span>
                <Button disabled={!canStart || pending || tooLong || !task.trim()} onClick={() => void submit()}>
                  {pending ? "Starting" : "Start run"}
                </Button>
              </div>
            </div>
            {notice ? (
              <p role="alert" className="text-sm text-deny">
                {notice}
              </p>
            ) : null}
            {readError ? (
              <div role="alert" className="space-y-2 text-sm text-deny">
                <p>{readError} Retrying automatically.</p>
              </div>
            ) : runs.length === 0 ? (
              <p className="text-sm text-muted">No runs yet.</p>
            ) : (
              <ul className="space-y-2">
                {runs.map((run) => {
                  const badge = reviewBadge(run);
                  const open = openId === run.id;
                  return (
                    <li
                      key={run.id}
                      className="rounded-lg bg-bg p-3 shadow-[inset_0_0_0_1px_var(--color-border)]"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-sm">{run.task}</p>
                          <p className="mt-1 font-mono text-[11px] text-subtle">
                            {formatAgo(run.createdAt)} · {run.callsUsed === null
                              ? "Call count unavailable"
                              : `${run.callsUsed} model ${run.callsUsed === 1 ? "call" : "calls"}`}
                          </p>
                        </div>
                        <Badge tone={badge.tone}>{badge.label}</Badge>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-expanded={open}
                          onClick={() => toggle(run.id)}
                        >
                          {open ? "Hide details" : "Show details"}
                        </Button>
                        {isActiveState(run.state) ? (
                          <Button size="sm" variant="deny" onClick={() => void cancel(run.id)}>
                            Cancel run
                          </Button>
                        ) : null}
                      </div>
                      {open && (detailError ? (
                        <p role="alert" className="mt-3 text-sm text-deny">{detailError} Retrying automatically.</p>
                      ) : <RunDetails detail={sameSnapshot(run, detail) ? detail : null} />)}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </CardBody>
    </Card>
  );
}

function RunDetails({ detail }: { detail: RunDetail | null }) {
  if (!detail) return <p className="mt-3 text-sm text-muted">Loading details</p>;
  const usage = stageUsage(detail);
  const total = usage && totalTokens(usage);
  const calls = usage && stageTotals(usage);
  return (
    <div className="mt-3 space-y-3 border-t border-border pt-3">
      {!detail.chain.ok || detail.evidence === "MISMATCH" ? (
        <p role="alert" className="text-sm text-deny">The stored run and receipts disagree. Outputs are hidden.</p>
      ) : detail.steps.length === 0 ? (
        <p className="text-sm text-muted">No plan was recorded for this run.</p>
      ) : (
        <ol className="space-y-3">
          {detail.steps.map((step) => {
            const note = stepNote(step.state);
            return (
              <li key={step.index} className="text-sm">
                <div className="font-mono text-[11px] text-subtle">
                  Step {step.index + 1} · {step.kind}
                </div>
                <p className="break-words">{step.instruction}</p>
                {note ? <p className="mt-1 text-xs text-muted">{note}</p> : null}
                {step.output ? (
                  <p className="mt-1 whitespace-pre-wrap break-words rounded-md bg-bg-subtle p-2 text-xs">
                    {step.output}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      {usage && (
        <div className="space-y-2">
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs tabular-nums">
              <caption className="pb-2 text-left font-medium">Model work by stage</caption>
              <thead className="text-subtle">
                <tr>
                  <th scope="col" className="text-left">Stage and model</th>
                  <th scope="col" className="px-2">Attempts</th>
                  <th scope="col" className="px-2">Time (ms)</th>
                  <th scope="col" className="px-2">Input tokens</th>
                  <th scope="col">Output tokens</th>
                </tr>
              </thead>
              <tbody>
                {usage.map(row => (
                  <tr key={row.stage} className="border-t border-border">
                    <th scope="row" className="py-2 text-left font-medium">
                      {row.stage}<span className="block font-normal text-muted">{row.worker}</span>
                    </th>
                    <td className="px-2">{row.attempts}</td>
                    <td className="px-2">{row.latencyMs ?? "—"}</td>
                    <td className="px-2">{row.inputTokens ?? "—"}</td>
                    <td>{row.outputTokens ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {calls && (
                  <tr className="border-t border-border">
                    <th scope="row" colSpan={3} className="py-2 text-left font-medium">Model calls</th>
                    <td className="px-2">{calls.retries} {calls.retries === 1 ? "retry" : "retries"}</td>
                    <td>{calls.timeMs === null ? "—" : `${calls.timeMs.toLocaleString("en-US")} ms`}</td>
                  </tr>
                )}
                <tr className="border-t border-border font-semibold">
                  <th scope="row" colSpan={3} className="py-2 text-left">Accepted tokens</th>
                  <td colSpan={2}>{total === null ? "Unavailable" : total.toLocaleString("en-US")}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-xs text-muted">
            Call time includes retry waits and excludes work between stages.
            Accepted tokens combine input and output for successful replies only.
            A dash means the count or time is unavailable. Billing remains unverified.
          </p>
        </div>
      )}
      {detail.chain.ok && detail.evidence !== "MISMATCH" && detail.verdict ? (
        <div className="text-sm">
          <div className="font-mono text-[11px] text-subtle">Reviewer verdict (advisory)</div>
          <p>{detail.verdict}</p>
          {detail.reviewReasons.length > 0 ? (
            <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-muted">
              {detail.reviewReasons.map((reason, index) => (
                <li key={index} className="break-words">
                  {reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <p className="font-mono text-[11px] text-subtle">
        {detail.receipts.length} {detail.receipts.length === 1 ? "receipt" : "receipts"} ·{" "}
        {evidenceLabel(detail)}{detail.callsUsed !== null && ` · ${detail.callsUsed} of ${detail.maxCalls} model calls`}
      </p>
    </div>
  );
}

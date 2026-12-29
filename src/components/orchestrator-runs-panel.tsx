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
  stateBadge,
  stepNote,
  type RunDetail,
  type RunEnvelope,
  type RunSummary,
} from "@/lib/frontier/orchestrator/run-view";

const RUNS_URL = "/api/orchestrator/runs";
const POLL_MS = 3_000;
const MAX_TASK_CHARS = 4_000;

type Reply = { ok: true; data: RunEnvelope } | { ok: false; message: string; status: number };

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
    if (!response.ok || !data || data.error) {
      return {
        ok: false,
        status: response.status,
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
  const [readError, setReadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [canStart, setCanStart] = useState<boolean | null>(null);
  const submission = useRef<{ task: string; id: string } | null>(null);
  const [pending, setPending] = useState(false);
  // Bumping `tick` asks for a fresh read; the effect below is the only reader.
  const [tick, setTick] = useState(0);
  const reload = () => setTick((n) => n + 1);

  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopRead = () => {
      controller?.abort();
      clearTimeout(timer);
    };

    function unavailable(status: number, message: string) {
      setDetail(null);
      setCanStart(null);
      if (status === 401 || status === 403) {
        setRuns([]);
        setTask("");
        submission.current = null;
        setNotice(null);
        setReadError(null);
        setBlocked(message);
      } else {
        setReadError(message);
      }
    }

    async function load() {
      stopRead();
      if (document.hidden) return;
      controller = new AbortController();
      const { signal } = controller;
      const list = await call(RUNS_URL, { signal });
      if (signal.aborted) return;
      if (!list.ok) {
        setRuns([]);
        unavailable(list.status, list.message);
        return;
      }
      const { runs: rows, canStart: enabled } = list.data;
      if (!rows || typeof enabled !== "boolean") {
        setRuns([]);
        unavailable(0, "The run list could not be verified.");
        return;
      }
      setBlocked(null);
      setCanStart(enabled);
      setRuns(rows);
      const selected = rows.find(row => row.id === openId);
      if (selected) {
        const one = await call(`${RUNS_URL}/${encodeURIComponent(selected.id)}`, { signal });
        if (signal.aborted) return;
        if (!one.ok) {
          unavailable(one.status, one.message);
          return;
        }
        const fresh = one.data.run;
        if (!fresh || fresh.id !== selected.id) {
          unavailable(0, "The server returned a different run. Refresh to try again.");
          return;
        }
        setDetail(fresh);
        setRuns(rows.map(row => row.id === fresh.id ? fresh : row));
      } else {
        setDetail(null);
      }
      setReadError(null);
      // Schedule only after both responses settle. Slow reads must be able to finish.
      if (rows.some(row => isActiveState(row.state))) timer = setTimeout(load, POLL_MS);
    }

    function visibilityChanged() {
      stopRead();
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
      document.removeEventListener("visibilitychange", visibilityChanged);
      stopRead();
    };
  }, [openId, tick]);

  async function submit() {
    if (!canStart || pending) return;
    if (submission.current?.task !== task) submission.current = { task, id: crypto.randomUUID() };
    setPending(true);
    setNotice(null);
    const created = await call(RUNS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task, requestId: submission.current.id }),
    });
    setPending(false);
    if (!created.ok || !created.data.run) {
      setCanStart(null);
      setNotice(created.ok ? "Submission status unknown. Retry the same task to check it." : created.message);
      reload();
      return;
    }
    submission.current = null;
    setTask("");
    reload();
  }

  async function cancel(id: string) {
    const cancelled = await call(`${RUNS_URL}/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!cancelled.ok) setNotice(cancelled.message);
    reload();
  }

  function toggle(id: string) {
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
        <Button variant="secondary" disabled={pending} onClick={() => { setDetail(null); reload(); }}>
          Refresh runs
        </Button>
        {readError && <p role="alert" className="text-sm text-deny">{readError}</p>}
        {blocked ? (
          <p role="status" className="text-sm text-muted">
            {blocked}
          </p>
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
            {runs.length === 0 ? (
              !readError && <p className="text-sm text-muted">{canStart === null ? "Loading runs" : "No runs yet."}</p>
            ) : (
              <ul className="space-y-2">
                {runs.map((run) => {
                  const badge = stateBadge(run.state, run.failureCode, run.deferredSteps ?? 0, run.verdict);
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
                            {formatAgo(run.createdAt)} · {run.callsUsed} model{" "}
                            {run.callsUsed === 1 ? "call" : "calls"}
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
                      {open && !readError ? <RunDetails detail={detail?.id === run.id ? detail : null} /> : null}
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
  if (detail.evidence === "MISMATCH" || !detail.chain.ok) {
    return <p role="alert" className="mt-3 text-sm text-deny">Receipt check failed. Saved output is hidden.</p>;
  }
  return (
    <div className="mt-3 space-y-3 border-t border-border pt-3">
      {detail.steps.length === 0 ? (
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
      {detail.verdict ? (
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
        {detail.evidence === "MATCH" ? "Saved content matches the receipts" : "No verified review yet"} · {detail.callsUsed} of{" "}
        {detail.maxCalls} model calls
      </p>
    </div>
  );
}

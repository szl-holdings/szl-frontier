import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PLAN_STEPS, PLAN_SYSTEM_PROMPT, REVIEW_SYSTEM_PROMPT, parsePlan, parseVerdict } from "./parse.ts";

function exampleIn(prompt: string): string {
  const examples = prompt.split("\n").filter((line) => line.trimStart().startsWith("{"));
  assert.equal(examples.length, 1, "expected exactly one JSON example");
  return examples[0];
}

test("the planner example passes the strict plan parser", () => {
  assert.equal(parsePlan(exampleIn(PLAN_SYSTEM_PROMPT)).ok, true);
});

test("the reviewer example passes the strict verdict parser", () => {
  assert.equal(parseVerdict(exampleIn(REVIEW_SYSTEM_PROMPT)).ok, true);
});

const step = (kind: string, instruction = "do the thing") => ({ kind, instruction });
const plan = (steps: unknown[]) => JSON.stringify({ steps });

test("a valid two-step plan parses", () => {
  const r = parsePlan(plan([step("analysis", "list risks"), step("code", "add a test")]));
  assert.deepEqual(r, {
    ok: true,
    steps: [
      { kind: "analysis", instruction: "list risks" },
      { kind: "code", instruction: "add a test" },
    ],
  });
});

test("surrounding whitespace is tolerated", () => {
  assert.equal(parsePlan(`\n  ${plan([step("analysis")])}  \n`).ok, true);
});

test("a fenced plan is refused, not unwrapped", () => {
  assert.deepEqual(parsePlan("```json\n" + plan([step("analysis")]) + "\n```"), { ok: false, code: "PLAN_UNPARSEABLE" });
});

test("a plan with leading prose is refused", () => {
  assert.deepEqual(parsePlan("Here is the plan: " + plan([step("analysis")])), { ok: false, code: "PLAN_UNPARSEABLE" });
});

test("non-object JSON is refused", () => {
  assert.deepEqual(parsePlan("[]"), { ok: false, code: "PLAN_UNPARSEABLE" });
  assert.deepEqual(parsePlan("null"), { ok: false, code: "PLAN_UNPARSEABLE" });
  assert.deepEqual(parsePlan('{"steps":"x"}'), { ok: false, code: "PLAN_UNPARSEABLE" });
});

test("a duplicated top-level key is refused", () => {
  assert.deepEqual(parsePlan('{"steps":[{"kind":"analysis","instruction":"a"}],"steps":[]}'), { ok: false, code: "PLAN_UNPARSEABLE" });
});

test("an empty plan is refused", () => {
  assert.deepEqual(parsePlan(plan([])), { ok: false, code: "PLAN_EMPTY" });
});

test("a plan over the step cap is refused", () => {
  assert.equal(MAX_PLAN_STEPS, 8);
  assert.equal(parsePlan(plan(Array.from({ length: 8 }, () => step("analysis")))).ok, true);
  assert.deepEqual(parsePlan(plan(Array.from({ length: 9 }, () => step("analysis")))), { ok: false, code: "PLAN_TOO_LONG" });
});

test("bad steps are refused", () => {
  for (const bad of [step("deploy"), step("analysis", ""), step("analysis", "   "), step("analysis", "x".repeat(2001)), { kind: "analysis" }, "x", null]) {
    assert.deepEqual(parsePlan(plan([bad])), { ok: false, code: "PLAN_BAD_STEP" });
  }
});

test("extra step fields are dropped", () => {
  const r = parsePlan(plan([{ kind: "analysis", instruction: "a", confidence: 0.99 }]));
  assert.deepEqual(r, { ok: true, steps: [{ kind: "analysis", instruction: "a" }] });
});

test("a valid verdict parses", () => {
  assert.deepEqual(parseVerdict('{"verdict":"AGREE","reasons":["ok"]}'), { ok: true, verdict: "AGREE", reasons: ["ok"] });
  assert.equal(parseVerdict('{"verdict":"DISAGREE","reasons":[]}').ok, true);
  assert.equal(parseVerdict('{"verdict":"ABSTAIN","reasons":["no basis"]}').ok, true);
});

test("validate decoded instructions and review reasons before storing or truncating them", () => {
  for (const invalid of ["a\u0000b", "a\ud800b", "a\udfffb"]) {
    assert.deepEqual(parsePlan(plan([step("code", invalid)])), { ok: false, code: "PLAN_BAD_STEP" });
    const review = JSON.stringify({ verdict: "AGREE", reasons: ["ok", "x".repeat(1000) + invalid] });
    assert.deepEqual(parseVerdict(review), { ok: false, code: "REVIEW_UNPARSEABLE" });
  }
  const steps = [step("analysis", "Observe 🚀")];
  assert.deepEqual(parsePlan(plan(steps)), { ok: true, steps });
});

test("the reason limit keeps whole Unicode pairs and the existing UTF-16 length bound", () => {
  const exact = "x".repeat(998) + "🚀";
  const prefix = "x".repeat(999);
  const reasons = [exact + "!", prefix + "🚀", prefix + "ab"];
  assert.deepEqual(parseVerdict(JSON.stringify({ verdict: "AGREE", reasons })), {
    ok: true, verdict: "AGREE", reasons: [exact, prefix, prefix + "a"],
  });
});

test("verdicts outside the enum or malformed are refused", () => {
  for (const bad of [
    '{"verdict":"agree","reasons":["ok"]}',
    '{"verdict":"APPROVE","reasons":["ok"]}',
    '{"verdict":"AGREE"}',
    '{"verdict":"AGREE","reasons":[1]}',
    '{"verdict":"AGREE","reasons":"ok"}',
    '```json\n{"verdict":"AGREE","reasons":[]}\n```',
    'AGREE',
    '{"verdict":"AGREE","reasons":[],"verdict":"DISAGREE"}',
  ]) {
    assert.deepEqual(parseVerdict(bad), { ok: false, code: "REVIEW_UNPARSEABLE" }, bad);
  }
});

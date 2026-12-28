import { test } from "node:test";
import assert from "node:assert/strict";
import { isOperator, parseOperatorAllowlist } from "./operators.ts";

test("unset allow-list means nobody", () => {
  assert.deepEqual(parseOperatorAllowlist({}), []);
  assert.deepEqual(parseOperatorAllowlist({ SZL_ORCHESTRATOR_OPERATORS: "  " }), []);
});

test("entries are trimmed, lowercased, and non-emails dropped", () => {
  assert.deepEqual(
    parseOperatorAllowlist({ SZL_ORCHESTRATOR_OPERATORS: " A@X.com , ,b@y.com,notanemail " }),
    ["a@x.com", "b@y.com"],
  );
});

test("matching ignores case and surrounding spaces", () => {
  assert.equal(isOperator(" A@x.COM ", ["a@x.com"]), true);
});

test("a user with no email never matches", () => {
  assert.equal(isOperator(null, ["a@x.com"]), false);
  assert.equal(isOperator("", ["a@x.com"]), false);
});

test("an empty allow-list matches nobody", () => {
  assert.equal(isOperator("a@x.com", []), false);
});

test("a different address does not match", () => {
  assert.equal(isOperator("a@x.com.evil.test", ["a@x.com"]), false);
});

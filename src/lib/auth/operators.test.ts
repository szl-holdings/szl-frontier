// SPDX-License-Identifier: Apache-2.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { isOperator, parseOperatorAllowlist, BINDINGS_ENV, OPERATORS_ENV } from "./operators.ts";

const a = { id: "Account-A", email: "a@example.test" };
const b = { id: "Account-B", email: "b@example.test" };
const env = (bindings: unknown) => ({
  [OPERATORS_ENV]: " A@EXAMPLE.test , b@example.test ",
  [BINDINGS_ENV]: JSON.stringify(bindings),
});

test("a list of emails or bindings alone grants no access", () => {
  for (const values of [{}, { [OPERATORS_ENV]: a.email }, { [BINDINGS_ENV]: JSON.stringify([a]) }]) {
    assert.deepEqual(parseOperatorAllowlist(values), []);
  }
});

test("account IDs are exact and emails normalize within each pair", () => {
  const allowed = parseOperatorAllowlist(env([a, b]));
  assert.deepEqual(allowed, [a, b]);
  assert.equal(isOperator({ ...a, email: " A@Example.test " }, allowed), true);
  assert.equal(isOperator(b, allowed), true);
  for (const user of [
    { ...a, id: b.id }, { ...b, id: a.id }, { ...a, id: a.id.toLowerCase() },
    { ...a, id: "dev-user" }, { ...a, email: null }, { ...a, email: "" },
    { ...a, email: "a@example.test.other" }, { ...a, id: "" },
  ]) assert.equal(isOperator(user, allowed), false);
  assert.equal(isOperator(a, []), false);
});

test("removing an address revokes its binding", () => {
  const allowed = parseOperatorAllowlist({ ...env([a,b]), [OPERATORS_ENV]: b.email });
  assert.deepEqual(allowed, [b]);
  assert.equal(isOperator(a, allowed), false);
});

test("ambiguous or malformed binding configuration fails closed", () => {
  for (const bad of [
    {}, [null], [a, a], [a, { ...b, email: a.email.toUpperCase() }], [a, { ...b, id: a.id }],
    [a, { ...b, id: "dev-user" }], [a, { ...b, id: " " }], [a, { ...b, email: "invalid" }],
    [a, { ...b, id: 123 }], [a, { ...b, extra: true }],
  ]) assert.deepEqual(parseOperatorAllowlist(env(bad)), []);
  assert.deepEqual(parseOperatorAllowlist({ ...env([a]), [BINDINGS_ENV]: "[" }), []);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { dbStatusPayload } from "./db-status.ts";

const PG = "postgresql://app:secret@db.example:5432/app?sslmode=require";

test("qualified persistent PostgreSQL reports ok neon with no error", () => {
  const payload = dbStatusPayload({ DATABASE_URL: PG });
  assert.equal(payload.schema, "szl.frontier.db-status/v1");
  assert.equal(payload.source, "neon");
  assert.equal(payload.ok, true);
  assert.equal(payload.error, null);
  assert.equal(payload.ephemeralInProduction, false);
  assert.match(payload.reason, /DATABASE_URL set/);
});

test("strict production without DATABASE_URL reports the honest error", () => {
  const payload = dbStatusPayload({ SZL_ENV: "production" });
  assert.equal(payload.source, "pglite");
  assert.equal(payload.ok, false);
  assert.ok(payload.error);
  assert.match(payload.error, /requires a PostgreSQL DATABASE_URL/);
});

test("explicit ephemeral production is flagged, never hidden", () => {
  const payload = dbStatusPayload({ NODE_ENV: "production", SZL_ALLOW_EPHEMERAL_DB: "1" });
  assert.equal(payload.source, "pglite");
  assert.equal(payload.ok, true);
  assert.equal(payload.ephemeralInProduction, true);
});

test("the payload never carries the URL or credentials", () => {
  for (const env of [{ DATABASE_URL: PG }, { SZL_ENV: "production" }]) {
    const rendered = JSON.stringify(dbStatusPayload(env));
    assert.ok(!rendered.includes("secret"), rendered);
    assert.doesNotMatch(rendered, /postgres(ql)?:\/\//);
    assert.ok(!("url" in dbStatusPayload(env)));
  }
});

test("a non-postgres DATABASE_URL is a configuration error, not a fallback", () => {
  const payload = dbStatusPayload({ DATABASE_URL: "mysql://localhost/db" });
  assert.equal(payload.source, "neon");
  assert.equal(payload.ok, false);
  assert.match(payload.error ?? "", /postgres/);
});

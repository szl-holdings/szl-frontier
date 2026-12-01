import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const projection = JSON.parse(readFileSync(resolve(root, "public/szl/PROJECTION.json"), "utf8"));
const exactAssets = {
  "public/favicon.svg": "6e2dc7c9794dc452fbccb44ffadbd168c2584361904e8bcaeba542427d9e1a3a",
  "public/szl/szl-tokens.css": "94925165c9c80831cc67d6ea405ea468ab2aff57ef8474863b7431ca8391a57a",
  "public/szl/SOURCE.json": "b243c96a93ab5b78e8093ae08e098ce051c8f61b6e45b90a9ebdce32fba36924",
  "public/szl/szl-icon-32.svg": "6e2b7d72a3af3d9602b79de41df0194ede6496a9661f057108ec224c0efc92e6",
  "public/__grok/icon-180.png": "ddeb873e960f14c41078d82cad4f7bb5a40dca555867ac3c3fb869ce46bbef6c",
};

test("native assets are the exact admitted bytes, with an explicit subset projection", () => {
  assert.equal(projection.repository, "https://github.com/szl-holdings/szl-brand");
  assert.equal(projection.bundle_revision, "218476fd5eb54393eefbc153e5223c0f73194495");
  assert.equal(projection.qualified_token_source_revision, "90b1048c920ee54c35aa85cce96f9f4e06e85839");
  assert.deepEqual(projection.assets.map((a) => a.installed_path).sort(), Object.keys(exactAssets).sort());
  assert.match(projection.qualification, /Unsigned projection metadata/);
  for (const asset of projection.assets) {
    const path = resolve(root, asset.installed_path);
    assert.ok(path.startsWith(root + sep));
    // Inspect and read the same opened file. O_NOFOLLOW rejects a replacement
    // symlink atomically; a separate lstat/read pair would have a race window.
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      assert.ok(fstatSync(descriptor).isFile());
      const body = readFileSync(descriptor);
      assert.equal(body.length, asset.bytes);
      assert.equal(createHash("sha256").update(body).digest("hex"), exactAssets[asset.installed_path]);
    } finally {
      closeSync(descriptor);
    }
    assert.equal(asset.sha256, exactAssets[asset.installed_path]);
    assert.match(asset.source_revision, /^[a-f0-9]{40}$/);
  }
});

test("the shell loads native tokens after Tailwind defaults and retains the checked auth/PWA contracts", () => {
  const rootSource = readFileSync(resolve(root, "src/routes/__root.tsx"), "utf8");
  assert.ok(rootSource.indexOf('/szl/szl-tokens.css?v=94925165c9c8') > rootSource.indexOf('href: appCss'));
  assert.match(rootSource, /<AuthProvider>/);
  assert.match(rootSource, /<PreviewHostBridge \/>/);
  assert.match(rootSource, /href: "\/__grok\/manifest.webmanifest"/);
  assert.match(rootSource, /href: "\/__grok\/icon-180.png"/);
  const mark = readFileSync(resolve(root, "src/components/mark.tsx"), "utf8");
  assert.match(mark, /src="\/szl\/szl-icon-32.svg\?v=6e2b7d72a3af"/);
  assert.doesNotMatch(mark, /<(?:svg|path|rect|circle)\b/);
});

test("reduced motion cannot start a universal first-frame layout transition", () => {
  const css = readFileSync(resolve(root, "src/styles.css"), "utf8");
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /animation: none !important; transition: none !important; scroll-behavior: auto !important/);
  assert.doesNotMatch(reduced, /(?:animation|transition)-duration:\s*0?\.0*1ms/);
});

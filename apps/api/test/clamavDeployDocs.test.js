import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");

test("contoh env production memuat pengaturan ClamAV yang fail-closed", () => {
  const example = read("../../../deploy/env.production.example");
  assert.match(example, /^CLAMAV_HOST=\S+/m);
  assert.match(example, /^CLAMAV_PORT=3310$/m);
  assert.match(example, /^CLAMAV_REQUIRED=true$/m);
  assert.doesNotMatch(example, /^CLAMAV_REQUIRED=(false|0|no)\s*$/m);
});

test("README-deploy menjelaskan ClamAV: 503, EICAR, dan larangan mematikan di production", () => {
  const readme = read("../../../deploy/README-deploy.md");
  assert.match(readme, /## 14\. Antivirus ClamAV/);
  for (const needle of ["CLAMAV_HOST", "503", "EICAR", "CLAMAV_REQUIRED=false"]) {
    assert.ok(readme.includes(needle), "README-deploy.md harus menyebut " + needle);
  }
});

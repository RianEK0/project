import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, "..", "app", "(app)", "dispositions", "page.jsx"), "utf8");

function indexOfOnce(text, needle) {
  const first = text.indexOf(needle);
  assert.notEqual(first, -1, "tidak ditemukan: " + needle);
  assert.equal(text.indexOf(needle, first + 1), -1, "muncul lebih dari sekali: " + needle);
  return first;
}

test("form kirim disposisi memanggil requestDisposition, bukan POST langsung", () => {
  assert.match(source, /<form onSubmit=\{requestDisposition\}/);
  assert.equal(source.includes("submitDisposition"), false);
});

test("satu-satunya POST /dispositions ada di dalam confirmDisposition", () => {
  const post = indexOfOnce(source, 'apiFetch("/dispositions", {');
  const confirmStart = indexOfOnce(source, "async function confirmDisposition()");
  const nextFunction = indexOfOnce(source, "async function openDetail(");
  assert.ok(confirmStart < post && post < nextFunction);
});

test("requestDisposition tidak memanggil API", () => {
  const start = indexOfOnce(source, "function requestDisposition(");
  const end = indexOfOnce(source, "function cancelConfirm(");
  assert.ok(start < end);
  assert.equal(source.slice(start, end).includes("apiFetch("), false);
});

test("dialog konfirmasi memuat arsip, penerima, dan peringatan unit lain", () => {
  assert.ok(source.includes('title="Konfirmasi penerima disposisi"'));
  assert.ok(source.includes('label="Arsip"'));
  assert.ok(source.includes('label="Penerima"'));
  assert.ok(source.includes("pendingSend.outsideArchiveUnit"));
});

test("yang dikirim adalah payload yang sudah ditinjau", () => {
  assert.ok(source.includes("JSON.stringify(pendingSend.payload)"));
});

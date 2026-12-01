import test from "node:test";
import assert from "node:assert/strict";
import { guardWebAuthn, verifyAuthentication, verifyRegistration } from "../src/services/webauthnVerify.js";
import { HttpError } from "../src/utils/http.js";

const opts = {
  expectedChallenge: "tantangan-uji",
  expectedOrigin: "http://localhost:3100",
  expectedRPID: "localhost",
  requireUserVerification: true
};

function isHttp(status, message) {
  return (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, status);
    assert.equal(error.message, message);
    assert.equal(error.details, undefined);
    return true;
  };
}

test("kegagalan pustaka dipetakan ke 4xx tanpa membocorkan alasan asli", async () => {
  const verify = guardWebAuthn(async () => {
    throw new Error("Unexpected authentication response origin https://evil.example");
  }, 401, "Verifikasi passkey gagal");
  await assert.rejects(verify({}), isHttp(401, "Verifikasi passkey gagal"));
});

test("hasil sukses diteruskan apa adanya", async () => {
  const verify = guardWebAuthn(async (o) => ({ verified: true, o }), 401, "x");
  const out = await verify({ a: 1 });
  assert.equal(out.verified, true);
  assert.deepEqual(out.o, { a: 1 });
});

test("pustaka asli: respons login sampah ditolak 401", async () => {
  await assert.rejects(
    verifyAuthentication({ ...opts, response: {}, credential: { id: "x", publicKey: new Uint8Array(32), counter: 0 } }),
    isHttp(401, "Verifikasi passkey gagal")
  );
});

test("pustaka asli: respons pendaftaran sampah ditolak 422", async () => {
  await assert.rejects(
    verifyRegistration({ ...opts, response: {} }),
    isHttp(422, "Passkey tidak dapat diverifikasi")
  );
});

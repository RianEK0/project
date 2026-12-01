import test from "node:test";
import assert from "node:assert/strict";
import { addConnection, canAddConnection, pushToUser, removeConnection } from "../src/services/sseManager.js";

function fakeRes() {
  return { log: [], write(data) { this.log.push(data); } };
}

function cleanup(entries) {
  for (const [userId, res] of entries) removeConnection(userId, res);
}

test("satu akun dibatasi tiga koneksi; yang keempat ditolak dan tidak terdaftar", () => {
  const added = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      const res = fakeRes();
      assert.equal(canAddConnection(9001), true);
      assert.equal(addConnection(9001, res), true);
      added.push([9001, res]);
    }
    const keempat = fakeRes();
    assert.equal(canAddConnection(9001), false);
    assert.equal(addConnection(9001, keempat), false);
    pushToUser(9001, { id: 1 });
    assert.equal(keempat.log.length, 0);
    for (const [, res] of added) assert.equal(res.log.length, 1);
    assert.equal(canAddConnection(9002), true);
  } finally {
    cleanup(added);
  }
});

test("menutup satu koneksi membebaskan slot untuk akun yang sama", () => {
  const added = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      const res = fakeRes();
      assert.equal(addConnection(9003, res), true);
      added.push([9003, res]);
    }
    assert.equal(canAddConnection(9003), false);
    const [userId, res] = added.shift();
    removeConnection(userId, res);
    assert.equal(canAddConnection(9003), true);
    const baru = fakeRes();
    assert.equal(addConnection(9003, baru), true);
    added.push([9003, baru]);
  } finally {
    cleanup(added);
  }
});

test("batas total 200 koneksi berlaku lintas akun", () => {
  const added = [];
  try {
    for (let i = 0; i < 200; i += 1) {
      const res = fakeRes();
      assert.equal(addConnection(10000 + i, res), true);
      added.push([10000 + i, res]);
    }
    assert.equal(canAddConnection(20000), false);
    assert.equal(addConnection(20000, fakeRes()), false);
    const [userId, res] = added.pop();
    removeConnection(userId, res);
    assert.equal(canAddConnection(20000), true);
  } finally {
    cleanup(added);
  }
});

test("removeConnection untuk koneksi yang tidak terdaftar tidak mengubah hitungan", () => {
  const res = fakeRes();
  removeConnection(9100, res);
  assert.equal(canAddConnection(9100), true);
});

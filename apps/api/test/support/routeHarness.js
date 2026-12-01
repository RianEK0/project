// Harness tes rute tanpa basis data dan tanpa membuka port jaringan.
//
// - pool.query dan pool.connect diganti dengan mock (config/db.js memanggil pool.query saat dipanggil,
//   sehingga mengganti properti pada objek pool sudah cukup).
// - Permintaan disuntikkan langsung ke aplikasi Express lewat objek IncomingMessage/ServerResponse di memori;
//   tidak ada server yang mendengarkan.
// - Token akses ditandatangani dengan secret bawaan mode pengembangan (tidak ada berkas .env yang dibaca).
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import express from "express";
import { pool } from "../../src/config/db.js";
import { signAccessToken } from "../../src/services/tokens.js";
import { errorHandler } from "../../src/middleware/error.js";

const originalQuery = pool.query;
const originalConnect = pool.connect;

// handler(sql, params) -> { rows, rowCount } atau undefined (dianggap hasil kosong).
export function installDbMock(handler) {
  const calls = [];
  const run = async (sql, params = []) => {
    const text = typeof sql === "string" ? sql : sql?.text || "";
    calls.push({ sql: text, params });
    const result = (await handler(text, params)) || {};
    const rows = result.rows || [];
    return { rows, rowCount: result.rowCount ?? rows.length };
  };
  pool.query = run;
  pool.connect = async () => ({ query: run, release() {} });
  return calls;
}

export function restoreDb() {
  pool.query = originalQuery;
  pool.connect = originalConnect;
}

// Baris pengguna seperti yang dikembalikan kueri `authenticate` (middleware/auth.js).
export function sessionUserRow(user) {
  return {
    id: user.id,
    name: user.name || `User ${user.id}`,
    username: user.username || `user${user.id}`,
    email: user.email || `user${user.id}@contoh.test`,
    role: user.role,
    security_clearance: user.securityClearance ?? 1,
    unit_id: user.unitId ?? null,
    is_active: true,
    token_version: 0,
    must_change_password: false,
    mfa_enabled: true,
    passkey_enabled: true,
    unit_name: null,
    session_db_id: user.sessionDbId ?? 1,
    session_token_version: 0,
    session_auth_methods: ["pwd", "totp"],
    step_up_action: null,
    step_up_at: null,
    last_seen_at: new Date()
  };
}

export function isAuthenticateQuery(sql) {
  return /JOIN user_sessions us ON us\.user_id = u\.id AND us\.session_hash = \$2/.test(sql);
}

export function bearerFor(user) {
  const token = signAccessToken(
    { id: user.id, role: user.role, token_version: 0, mfaVerified: true, authenticationMethods: ["pwd", "totp"] },
    { sessionId: randomUUID() }
  );
  return `Bearer ${token}`;
}

export function appWith(mountPath, router) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
  app.use(errorHandler);
  return app;
}

export function inject(app, { method = "GET", url = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = new http.IncomingMessage(new net.Socket());
    req.method = method;
    req.url = url;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    req.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    if (payload) {
      req.headers["content-type"] = "application/json";
      req.headers["content-length"] = String(payload.length);
      req.push(payload);
    }
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.write = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      return true;
    };
    res.end = (chunk) => {
      if (chunk && typeof chunk !== "function") chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve({ status: res.statusCode, headers: res.getHeaders(), text, json });
      return res;
    };
    try {
      app(req, res);
    } catch (error) {
      reject(error);
    }
  });
}

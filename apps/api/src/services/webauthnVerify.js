import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { createHttpError } from "../utils/http.js";

// Pustaka WebAuthn melempar Error biasa untuk input klien yang tidak sah
// (origin, rpId, user verification, penghitung, bentuk respons). Tanpa pembungkus ini
// errorHandler memetakannya ke HTTP 500. Alasan asli sengaja tidak diteruskan ke klien.
export function guardWebAuthn(verifyFn, status, message) {
  return async function guardedVerify(options) {
    try {
      return await verifyFn(options);
    } catch {
      throw createHttpError(status, message);
    }
  };
}

export const verifyAuthentication = guardWebAuthn(verifyAuthenticationResponse, 401, "Verifikasi passkey gagal");
export const verifyRegistration = guardWebAuthn(verifyRegistrationResponse, 422, "Passkey tidak dapat diverifikasi");

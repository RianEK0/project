// Content-Security-Policy berbasis nonce untuk SIPADI (dipakai oleh proxy.js).
//
// script-src memakai nonce + 'strict-dynamic' tanpa 'unsafe-inline', sehingga skrip inline yang disisipkan penyerang
// tidak dieksekusi. Next.js membaca nonce dari header CSP pada permintaan dan memasangnya pada skrip kerangka
// kerja dan bundel halaman (halaman harus dirender dinamis; lihat app/layout.jsx).
//
// style-src sengaja tetap 'unsafe-inline': antarmuka memakai atribut style (lebar bilah progres, indentasi
// organisasi, next/image) dan react-select menyisipkan elemen <style> tanpa nonce. Risiko tersisa: injeksi CSS.

export const DEFAULT_API_URL = "http://localhost:4000/api";

export function apiOriginFrom(value) {
  try {
    return new URL(value || DEFAULT_API_URL).origin;
  } catch {
    return "http://localhost:4000";
  }
}

// 16 byte acak dari CSPRNG (Web Crypto tersedia di Node dan runtime Next.js), dikodekan base64.
export function generateNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

export function buildContentSecurityPolicy({ nonce, isDev = false, apiOrigin = apiOriginFrom() }) {
  if (!/^[A-Za-z0-9+/=]{16,}$/.test(String(nonce || ""))) throw new Error("nonce CSP tidak valid");
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${apiOrigin}${isDev ? " ws: wss:" : ""}`,
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ");
}

// Menyiapkan nonce, header CSP, dan salinan header permintaan yang memuat keduanya
// (Next.js membaca nonce dari header CSP permintaan saat merender).
export function prepareCsp(incomingHeaders, { isDev = false, apiOrigin } = {}) {
  const nonce = generateNonce();
  const csp = buildContentSecurityPolicy({ nonce, isDev, apiOrigin });
  const requestHeaders = new Headers(incomingHeaders);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  return { nonce, csp, requestHeaders };
}

import { NextResponse } from "next/server";
import { apiOriginFrom, prepareCsp } from "./lib/csp.mjs";

// Next.js 16: proxy menggantikan middleware. Membuat nonce baru untuk setiap permintaan halaman
// dan memasang CSP pada respons. Rute /api (diteruskan ke Express) dan berkas statis tidak melewatinya.
const isDev = process.env.NODE_ENV === "development";
const apiOrigin = apiOriginFrom(process.env.NEXT_PUBLIC_API_URL);

export function proxy(request) {
  const { csp, requestHeaders } = prepareCsp(request.headers, { isDev, apiOrigin });
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" }
      ]
    }
  ]
};

import "./globals.css";
import { connection } from "next/server";
import { AuthProvider } from "../components/AuthProvider";

export const metadata = {
  title: "SIPADI",
  description: "Sistem Pengarsipan dan Disposisi Inspektorat"
};

export default async function RootLayout({ children }) {
  // CSP berbasis nonce hanya bekerja pada halaman yang dirender dinamis: nonce dibuat per permintaan di proxy.js.
  await connection();
  return (
    <html lang="id">
      <body>
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}

"use client";

import { useState } from "react";
import { Send, ShieldAlert } from "lucide-react";
import { apiFetch } from "../../../lib/api";

const CATEGORIES = [
  { value: "perangkat_hilang", label: "Kehilangan perangkat (laptop, ponsel, kunci keamanan)" },
  { value: "phishing", label: "Dugaan phishing (email, pesan, atau situs palsu)" },
  { value: "akses_tidak_sah", label: "Akses tidak sah ke akun atau arsip" },
  { value: "salah_kirim", label: "Salah kirim arsip atau disposisi" },
  { value: "kebocoran_data", label: "Kebocoran data" },
  { value: "lainnya", label: "Lainnya" }
];

export default function IncidentReportPage() {
  const [category, setCategory] = useState(CATEGORIES[0].value);
  const [description, setDescription] = useState("");
  const [archiveId, setArchiveId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    setError("");
    setSuccess("");
    setSubmitting(true);
    try {
      const body = { category, description };
      if (archiveId.trim()) body.archiveId = Number(archiveId);
      const result = await apiFetch("/security/incidents", { method: "POST", body: JSON.stringify(body) });
      setSuccess(result?.message || "Laporan insiden terkirim ke Admin dan Inspektur.");
      setDescription("");
      setArchiveId("");
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-red-50 p-2.5 text-red-600">
          <ShieldAlert size={22} />
        </div>
        <div>
          <h1 className="text-xl font-bold text-slate-900">Laporkan Insiden Keamanan</h1>
          <p className="mt-1 text-sm leading-relaxed text-slate-600">
            Laporan diteruskan ke Admin dan Inspektur dan tercatat di audit log. Jangan menuliskan kata sandi, kode OTP,
            kode pemulihan, atau isi dokumen rahasia di sini.
          </p>
        </div>
      </div>

      <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm leading-relaxed text-amber-900">
        Bila perangkat hilang atau akun diduga dibobol, cabut sesi lain di menu Pengaturan Akun, lalu hubungi Admin secara langsung.
      </div>

      <form onSubmit={handleSubmit} className="space-y-5 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <div>
          <label htmlFor="incident-category" className="mb-1.5 block text-sm font-semibold text-slate-700">Jenis insiden</label>
          <select
            id="incident-category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm"
          >
            {CATEGORIES.map((item) => (
              <option key={item.value} value={item.value}>{item.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="incident-description" className="mb-1.5 block text-sm font-semibold text-slate-700">Uraian kejadian</label>
          <textarea
            id="incident-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            required
            minLength={10}
            maxLength={2000}
            rows={6}
            placeholder="Apa yang terjadi, kapan, dan apa yang sudah Anda lakukan."
            className="w-full rounded-xl border border-slate-200 p-3 text-sm"
          />
          <p className="mt-1 text-xs text-slate-400">{description.length}/2000 karakter (minimal 10)</p>
        </div>
        <div>
          <label htmlFor="incident-archive" className="mb-1.5 block text-sm font-semibold text-slate-700">ID arsip terkait (opsional)</label>
          <input
            id="incident-archive"
            type="number"
            min={1}
            value={archiveId}
            onChange={(e) => setArchiveId(e.target.value)}
            className="h-11 w-full rounded-xl border border-slate-200 px-3 text-sm"
          />
        </div>
        {error ? <p className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p> : null}
        {success ? <p className="rounded-xl bg-green-50 p-3 text-sm text-green-700">{success}</p> : null}
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-red-600 px-5 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-60"
        >
          <Send size={16} /> {submitting ? "Mengirim..." : "Kirim laporan"}
        </button>
      </form>
    </div>
  );
}

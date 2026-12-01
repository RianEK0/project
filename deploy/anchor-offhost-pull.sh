#!/usr/bin/env bash
# Salinan jangkar audit SIPADI di luar server (README-deploy bagian 15). Dijalankan dari mesin lain (lab: Mac pengembang).
# Menarik berkas jangkar lewat SSH, memastikan salinan lokal tetap AWALAN berkas di server (berkas jangkar hanya boleh
# bertambah), lalu menambahkan baris baru. Keluar 1 bila berkas di server bukan kelanjutan salinan lokal (jangkar ditulis
# ulang atau dipotong oleh pihak dengan akses root), 2 bila server tidak dapat dibaca.
set -u
HOST="${ANCHOR_HOST:-sipadi-lab-key}"
REMOTE="${ANCHOR_REMOTE:-/var/lib/sipadi-anchor/audit-anchors.jsonl}"
DIR="${ANCHOR_LOCAL_DIR:-$HOME/sipadi-anchor-luar}"
LOCAL="$DIR/audit-anchors.jsonl"
mkdir -p "$DIR" && chmod 700 "$DIR" && touch "$LOCAL" && chmod 600 "$LOCAL"
TMP=$(mktemp "$DIR/.server.XXXXXX"); trap 'rm -f "$TMP"' EXIT
ssh -o BatchMode=yes -o ConnectTimeout=8 "$HOST" "cat '$REMOTE'" > "$TMP" || { echo "GAGAL: berkas jangkar di server tidak dapat dibaca"; exit 2; }
nl=$(wc -l < "$LOCAL" | tr -d ' '); nr=$(wc -l < "$TMP" | tr -d ' ')
if [ "$nl" -gt "$nr" ] || { [ "$nl" -gt 0 ] && ! cmp -s "$LOCAL" <(head -n "$nl" "$TMP"); }; then
  echo "PERINGATAN: berkas jangkar di server BUKAN kelanjutan salinan luar server (lokal $nl baris, server $nr baris)."
  echo "Kemungkinan jangkar ditulis ulang atau dipotong. Salinan lokal tidak diubah; selidiki sebelum menulis jangkar baru."
  exit 1
fi
tail -n +"$((nl + 1))" "$TMP" >> "$LOCAL"
echo "OK: salinan luar server $nr jangkar (+$((nr - nl)) baru); terakhir: $(tail -n 1 "$LOCAL" | cut -c1-100)"

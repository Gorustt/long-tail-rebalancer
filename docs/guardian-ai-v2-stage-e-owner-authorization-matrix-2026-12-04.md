# GUARDIAN AI v2 — STAGE E OWNER AUTHORIZATION MATRIX

**Dokumen:** matriks otorisasi pemilik untuk Stage E (P4 — Demo + Regresi)
**Tanggal:** 2026-12-04
**Status:** DOKUMEN KEPUTUSAN — bukan otorisasi implementasi
**Sumber:** `docs/guardian-ai-v2-stage-e-implementation-plan-2026-12-04.md`
(1.048 baris, 94.158 byte, SHA-256 `d8b93d76fecfc2ed89d81b61c5dc154a9f4798fd21bc7e84c3c8a51a99c41936`)
**Baseline:** Technical Specification v1.4, P0 Implementation Plan v1.1, Stage C Implementation Plan v1.2
**Repo:** `Gorustt/long-tail-rebalancer`, branch `main`, HEAD `08bfeaf18b492db050ddbec630eead942c69b8bf`
**Deadline hackathon:** 16 Desember 2026 06:59 WIB (submit); pemenang 22 Desember 2026

---

> **PERINGATAN — BACA DULU.**
>
> 1. **Persetujuan rencana BUKAN izin implementasi.** Rencana Stage E sudah disusun dan
>    diserahkan, tetapi tidak satu pun item di dokumen ini diotorisasi untuk dikerjakan.
> 2. **Setiap lembar butuh otorisasi eksplisit yang terpisah.** Mengotorisasi satu lembar
>    hanya mengotorisasi lembar itu — tidak mengotorisasi lembar lain, tidak mengotorisasi
>    langkah berikutnya, dan tidak mengotorisasi keputusan owner yang masih terbuka
>    (RO-01, RO-02, RO-07, RO-08, RO-09, RO-10, RO-11, G-C7).
> 3. **TANPA persetujuan eksplisit untuk lembar itu, pekerjaan lembar itu tidak dimulai.**
>    Tidak ada pekerjaan yang "mengalir" dari lembar lain.
> 4. Dokumen ini hanya persiapan dan analisis. Tidak ada source code, test, konfigurasi,
>    atau workflow yang diubah untuk membuatnya.
>
> Angka test (713/713), build, typecheck, dan smoke 13/13 adalah angka yang **dilaporkan**
> Stage D dan Stage D follow-up — dokumen ini read-only dan **tidak menjalankan** build/test
> apa pun, jadi angka-angka itu tidak diverifikasi ulang di sini. Baseline regresi Stage E
> (713/713) harus direproduksi sekali sebelum implementasi lembar apa pun dimulai
> (rencana §8 Langkah 0).

---

## Cara memakai dokumen ini

Jawab **satu baris per lembar**, dengan format:

```
P0-1: Gas / Tahan — P0-2: Gas / Tahan — P0-3: Gas / Tahan — P0-4: Gas / Tahan
P0-5: Gas / Tahan — E1: Gas / Tahan — E2: Gas / Tahan — E3: Gas / Tahan
Video: Gas / Tahan
```

Boleh juga menjawab ringkas `"Gas semua kecuali [nomor]"` — tetapi setiap pengecualian harus
disebut eksplisit dengan nomornya; "Gas semua" tanpa pengecualian tetap dihitung sebagai
otorisasi kesembilan lembar sekaligus, dan **bukan** otorisasi untuk apa pun di luar kesembilan
lembar ini (bukan P2, bukan Pages, bukan live quote, bukan live Gemini, bukan commit/push).

**Aturan yang mengikat:**

- Satu "Gas" = otorisasi untuk **lembar itu saja**, dengan file, perubahan, dan batasan
  yang tercantum di lembar itu saja.
- Keputusan owner yang masih terbuka (RO-01, RO-02, RO-07, RO-08, RO-09, RO-10, RO-11,
  G-C7) **tidak diputuskan** oleh jawaban di dokumen ini — kecuali lembar itu secara
  eksplisit menyebut keputusan tersebut sebagai bagian dari keputusannya (lihat Lembar 4
  dan Lembar 7), dan itupun hanya sejauh yang ditulis di lembar itu.
- Bila jawaban owner datang terlambat, urutan di bagian B tetap berlaku; yang dipotong
  pertama adalah E1 dan E2 (demo tetap berfungsi tanpa compare dan tanpa baseline formal),
  bukan P0.

---

## Ringkasan sembilan lembar

| # | Lembar | Sumber rencana | Estimasi | Keputusan owner tambahan di luar "Gas"? |
|---|---|---|---|---|
| 1 | P0-1 — Radar → Analyze | §5.1 E-P0-1, §13 | M (1–2 hari kerja) | Tidak (pemicu sendiri); Ya untuk data demo (Lembar 4) |
| 2 | P0-2 — Panel Strategies minimal | §5.1 E-P0-2, §13 | S (< 1 hari kerja) | Tidak |
| 3 | P0-3 — Penanda "belum pernah dianalisis" | §5.1 E-P0-3, §13 | S (< 1 hari kerja) | Tidak |
| 4 | P0-4 — Paket data demo | §5.1 E-P0-4, §13 | S (< 1 hari kerja) | **Ya — wajib: otorisasi satu live run (P0-3/C1)** |
| 5 | P0-5 — Label Demo vs Live | §5.1 E-P0-5, §13 | S (< 1 hari kerja) | Tidak |
| 6 | E1 — Compare | §5.2 E-P1-1, §13 | M (1–2 hari kerja) | Tidak (untuk implementasi); otorisasi tahap tetap diperlukan |
| 7 | E2 — Regression 8 kasus | §5.2 E-P1-2, §13 | M–L | **Ya, sebagian: menutup RO-11 untuk 8 kasus; kasus 6 tetap menunggu RO-01** |
| 8 | E3 — Acceptance checklist | §5.2 E-P1-6, §13 | S–M | Tidak (pemeriksaan; defect yang ditemukan butuh otorisasi terpisah) |
| 9 | Rekaman ulang demo ≤ 3 menit | §15 butir 5, §9, §14 | S — estimasi reviewer (rencana tidak memberi angka) | Ya: review dan upload video adalah keputusan terpisah |

Skala estimasi dari rencana §13: S = satu sesi fokus pendek (< 1 hari kerja),
M = 1–2 hari kerja, L = > 2 hari kerja. Estimasi adalah perkiraan usaha, bukan janji tanggal.
Total P0 ≈ 1–2 sesi fokus (rencana §13).

---

## Lembar 1 — P0-1: Radar → Analyze (E-P0-1)

**Sumber:** rencana §5.1 E-P0-1, §7.2, §8 Langkah 1, §10 T1/T2, §13, §14.

### Tujuan dan manfaat

Pengguna memilih satu token di tabel Radar (atau menempelkan mint) dan menjalankan analisis
dari dashboard; hasilnya (status, alasan, runId, provenance) tampil di panel Analysis.
Manfaat: menutup gap demo-blocker G-E1 — hari ini satu-satunya jalur analisis adalah CLI
atau HTTP mentah (curl), sehingga langkah 2–3 alur demo §12 tidak dapat dilakukan dari
dashboard. Inilah lembar yang membuat demo end-to-end berfungsi.

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Diubah | `src/dashboard/site/app.js` | Aktifkan tombol Actions per baris + input mint + `POST /api/analyze` + render hasil |
| Diubah | `src/dashboard/site/index.html` | Section/panel Analysis + input mint + elemen status/runId/provenance |
| Diubah | `tests/backend-api.test.ts` | Perluasan: respons analyze untuk mint dari UI |
| Dibuat | — (tidak ada file baru) | Skenario smoke browser baru ditambahkan ke smoke yang sudah ada, bukan file repo baru |

### Perubahan teknis secara spesifik

1. Tombol Actions per baris di tabel Radar diaktifkan: hapus atribut `disabled` dan title
   "Token Analysis — next phase" (`app.js:199` saat ini).
2. Tambah input mint di dashboard (tempel mint address) sebagai alternatif memilih token
   dari tabel.
3. Dashboard memanggil `POST /api/analyze {mint, amountUsdc?, cluster?}` yang sudah ada
   (D1) — **tidak ada route baru, tidak ada perubahan server**.
4. Hasil (`AnalysisResult`: status, alasan, runId, provenance) dirender ke panel Analysis
   (panel itu sendiri dibangun di Lembar 2 / P0-2).
5. Perubahan bersifat aditif: tombol + panel baru; tabel Radar tidak diubah strukturnya.

### Dependency

- D1 (route `POST /api/analyze` sudah ada), B4 (`analyzeToken` sudah ada) — keduanya selesai.
- **Panel E-P0-2 (Lembar 2) sebagai target render** — urutan rencana §14: Lembar 2 dulu,
  lalu Lembar 1.
- Tidak bergantung pada E1/E2.

### Safety impact

- Memanggil endpoint yang sudah ada; **tidak menyentuh** signing, eksekusi, approval,
  Trade Engine, config, atau registry.
- Rate limit 6/menit, validasi mint (base58 32 byte), dan blokir quote G-C7
  (`jupiterTaker: null` → tidak ada quote yang pernah dicoba) **tetap berlaku di route** —
  tombol tidak mengubah satu pun dari ketiganya.
- Tidak ada route baru; tidak ada perubahan server; tidak ada kunci yang disentuh.

### Risiko dan rollback

- **Risiko: Sedang (dashboard).** Perubahan UI dapat merusak tampilan Radar yang sudah
  diaudit (F-A1 lolos) — mitigasi: perubahan aditif saja; smoke test sebelum/sesudah.
- **Rollback:** revert perubahan uncommitted di `app.js`, `index.html`,
  `tests/backend-api.test.ts` (revert file, bukan commit); tidak menyentuh history commit
  (HEAD `08bfeaf` tetap); jalankan ulang full suite untuk memastikan baseline 713 hijau.

### Test dan acceptance criteria

- (a) Klik Analyze pada SI (fixture) → panel menampilkan status + alasan + runId yang sama
  dengan respons HTTP.
- (b) Tanpa kredensial CoinGecko → panel menampilkan keadaan 503 yang jujur ("no CoinGecko
  credentials — demo runs on the recorded fixture"), bukan error generik.
- (c) Mint tidak valid → 400 ditampilkan sebagai pesan validasi, bukan crash.
- (d) Smoke browser 13/13 tetap hijau + 1 skenario baru (klik Analyze end-to-end).
- (Rencana §10 T1, T2.)

### Hal yang tidak boleh disentuh

- Tabel Radar (struktur); `src/server/*` (seluruh backend); `src/analysis/*`
  (`analyzeToken`, `quote.ts`, `strategies.ts`, dan semua file analisis);
  `src/agent/*` (Trade Engine); `src/actions/*`; `src/solana/*`; `config/*`
  (`analysis.json`, `policy.json`); `.github/workflows/*`; `state-demo/*`;
  registry `src/server/tools.ts`; Privacy Guard; rate limit 6/menit; limit chat 20/hari.

### Estimasi pekerjaan

- **M (1–2 hari kerja)** — rencana §13; risiko teknis Sedang. Satu-satunya P0 yang
  menyentuh interaksi; smoke browser adalah buktinya.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas P0-1?"** — otorisasi implementasi E-P0-1 saja, dengan file dan batasan di atas.
- Bukan otorisasi live run (Lembar 4) dan bukan otorisasi live quote (G-C7 / RO-08).
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 2 — P0-2: Panel Strategies minimal (E-P0-2)

**Sumber:** rencana §5.1 E-P0-2, §7.2, §10 T2, §13, §14.

### Tujuan dan manfaat

Satu panel yang merender satu AnalysisRecord tersimpan: status (verbatim), alasan (verbatim,
per baris), `validPoolCount`, provenance (endpoint + fetchedAt + freshness), metadata quote
atau "no quote taken", `failureReason` bila ada, dan 3 field versi — plus baris eksplisit
"LAYAK DIPANTAU unreachable: RO-01 threshold not set; RO-02 standard not decided" selama
kedua RO itu terbuka. Manfaat: menutup sebagian G-E4/G-E8 — hari ini status hanya ada sebagai
teks Chat dan JSON mentah, tidak ada permukaan Strategies.

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Diubah | `src/dashboard/site/app.js` | Panel Strategies baru (render record tersimpan) |
| Diubah | `src/dashboard/site/index.html` | Panel baru |
| Dibuat | — (tidak ada file baru) | Data dari respons `/api/analyze` atau `GET /api/analysis/:runId` — **tidak ada route baru** |

### Perubahan teknis secara spesifik

1. Tambah panel Strategies di dashboard yang membaca satu AnalysisRecord tersimpan.
2. Render **verbatim** (disalin kata-per-kata, tidak pernah diparafrasekan): status, alasan,
   `validPoolCount`, provenance, metadata quote, `failureReason`, 3 field versi
   (`scorerVersion`, `analysisRuleVersion`, `policyVersion`).
3. Bila record tidak membawa quote, tampilkan "no quote taken" — bukan "—" yang ambigu.
4. Selama `absoluteLiquidityThresholdUsd` dan `momentum.*` bernilai null di config, tampilkan
   baris RO-01/RO-02 yang eksplisit.
5. **Render-only: status tidak pernah dihitung ulang di browser** — hanya ditampilkan.

### Dependency

- D1 (`GET /api/analysis/:runId` sudah ada).
- Lembar 1 (P0-1): panel ini adalah target render-nya — tetapi urutan rencana §14
  mengerjakan panel ini **sebelum** pemicunya, agar pemicu langsung punya target render.
- Tidak bergantung pada E1/E2.

### Safety impact

- Render-only; **tidak menyentuh** status backend, safety gate, approval, signing, atau
  eksekusi; tidak ada logika status baru; tidak ada route baru.
- Status yang ditampilkan selalu nilai record tersimpan — sama dengan yang ditampilkan Chat.

### Risiko dan rollback

- **Risiko: Rendah.** Render-only dari data yang sudah ada.
- **Rollback:** revert perubahan uncommitted di `app.js` dan `index.html`; tidak menyentuh
  history commit; jalankan ulang full suite (baseline 713 hijau).

### Test dan acceptance criteria

- (a) Record TUNGGU (fixture e2e) dirender dengan status + alasan yang identik string
  dengan record (`GET /api/analysis/:runId` sebagai pembanding).
- (b) Record dengan `quote: undefined` menampilkan "no quote taken", bukan "—" yang ambigu.
- (c) Record DATA BELUM CUKUP menampilkan `failureReason`.
- (d) Baris RO-01/RO-02 muncul selama nilai-nilai itu null di config.
- (Rencana §10 T2.)

### Hal yang tidak boleh disentuh

- `src/server/*`; `src/analysis/*` (tidak ada logika status baru, tidak ada perubahan
  `strategies.ts`); `src/agent/*`; `config/*`; tabel Radar; registry `tools.ts`;
  Privacy Guard; tidak ada route baru.

### Estimasi pekerjaan

- **S (< 1 hari kerja)** — rencana §13; risiko teknis Rendah.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas P0-2?"** — otorisasi implementasi E-P0-2 saja, dengan file dan batasan di atas.
- Tidak ada keputusan owner tambahan untuk lembar ini.
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 3 — P0-3: Penanda "belum pernah dianalisis" di AI Chat (E-P0-3)

**Sumber:** rencana §5.1 E-P0-3, §7.2, §10 T2/T9, §13, §14.

### Tujuan dan manfaat

Bila `POST /api/chat` tidak menemukan record analisis untuk mint yang diminta, respons
membawa penanda eksplisit (`recordFound: false` + note "no analysis record for this mint yet
— run an analysis first") dan dashboard menampilkannya, bukan "—" yang diam. Manfaat:
menutup G-E5(b) — hari ini "—" tidak dapat dibedakan dari kegagalan, sehingga judge dapat
mengira sistem rusak padahal artinya "belum ada record".

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Diubah | `src/server/routes.ts` | Field tambahan pada respons chat — **aditif, bentuk lama tetap** |
| Diubah | `src/dashboard/site/app.js` | Tampilkan note |
| Diubah | `tests/backend-api.test.ts` | Test respons chat tanpa record |
| Dibuat | — (tidak ada file baru) | — |

### Perubahan teknis secara spesifik

1. `handleChat` (`routes.ts`) menambahkan field `recordFound` (boolean) dan `note` pada
   respons chat bila tidak ada record untuk mint yang diminta.
2. Bentuk respons lama tetap: field baru bersifat aditif; client lama mengabaikan field
   baru.
3. Dashboard (`app.js`) menampilkan note itu di area chat, bukan "—" yang diam.
4. Tidak ada route baru; tidak ada perubahan pada resolusi record (runId menang, lalu
   record terbaru untuk mint, lalu null).

### Dependency

- D1 (`handleChat` sudah ada) — selesai.
- **Tidak bergantung pada Lembar 1 (P0-1)** dan tidak bergantung pada lembar lain.
  Ini lembar yang paling independen di P0.

### Safety impact

- Perubahan respons aditif; **tidak menyentuh** Privacy Guard, limit 20/hari, cap 4.000
  token, refusal pre-check (`isActionRequest`), atau status backend.
- Tidak ada route baru; tidak ada jalur eksekusi; tidak ada perubahan pada cara status
  di-resolve (tetap verbatim dari record tersimpan).

### Risiko dan rollback

- **Risiko: Rendah.** Perubahan respons aditif; client lama mengabaikan field baru.
- **Rollback:** revert perubahan uncommitted di `routes.ts`, `app.js`,
  `tests/backend-api.test.ts`; tidak menyentuh history commit; jalankan ulang full suite
  (baseline 713 hijau).

### Test dan acceptance criteria

- (a) Chat dengan mint tanpa record → `recordFound: false` + note.
- (b) Chat dengan mint ber-record → `recordFound: true`, status verbatim seperti sebelumnya.
- (c) Chat tanpa mint → perilaku lama (record null, tanpa note yang menyesatkan).
- (Rencana §10 T2/T9.)

### Hal yang tidak boleh disentuh

- `src/chat/engine.ts`, `src/chat/context.ts`, `src/chat/provider.ts`,
  `src/chat/limits.ts` (engine, context, provider, limits tidak diubah);
  `src/server/tools.ts`, `src/server/api.ts`, `src/server/main.ts`;
  `src/analysis/*`; `src/agent/*`; `config/*`; tidak ada route baru.

### Estimasi pekerjaan

- **S (< 1 hari kerja)** — rencana §13; risiko teknis Rendah.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas P0-3?"** — otorisasi implementasi E-P0-3 saja, dengan file dan batasan di atas.
- Tidak ada keputusan owner tambahan untuk lembar ini.
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 4 — P0-4: Paket data demo (E-P0-4)

**Sumber:** rencana §5.1 E-P0-4, §9.1, §8 Langkah 1, §12, §13.

### Tujuan dan manfaat

Sediakan bukti terekam yang akan dipakai demo, sebelum demo dijalankan: (a) jalankan
analisis CLI sekali dengan Analyst key untuk token demo (SI + satu token kedua sebagai
pembanding narasi) sehingga `state/analysis/<tanggal>.jsonl` berisi record nyata;
(b) siapkan salinan `state-demo/` yang bersih sebagai direktori state demo; (c) catat
`runId` yang dihasilkan sebagai runId demo. Manfaat: menutup gap demo-blocker G-E3 — tanpa
ini, demo dari fresh clone menampilkan "No state yet" dan status "—".

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Dibuat (output, bukan kode) | `state/analysis/*.jsonl` | Record analisis hasil run (runtime, git-ignored) |
| Dibuat (catatan) | Catatan runId demo di dokumen demo | Bukan di repo publik bila mengandung data sensitif — record analisis tidak mengandung data sensitif |
| Dibuat/diubah (kode) | — (tidak ada file kode) | **Lembar ini tidak mengubah satu baris kode pun** |

### Perubahan teknis secara spesifik

1. Jalankan CLI analisis yang sudah ada (B4) satu kali dengan Analyst key untuk token demo.
2. Salin `state-demo/` yang bersih ke direktori kerja demo (mis. `/tmp/guardian-demo-state`
   — rencana §9.1).
3. Catat `runId` yang dihasilkan sebagai runId demo.
4. **JANGAN jalankan server dengan `state-demo/` asli:** `/api/analyze` menulis history ke
   `<stateDir>/analysis/`, dan fixture yang di-commit tidak boleh ditulis (rencana §9.1).

### Dependency

- A1 (Analyst key — sudah ada, **berakhir 31 Des 2026**), B4 (CLI sudah ada).
- **Otorisasi owner untuk satu live run (P0-3/C1) — BELUM ADA.** Ini dependensi keputusan,
  bukan dependensi kode.
- **Alternatif tanpa live run** (bila otorisasi tidak datang): demo memakai record yang
  dihasilkan test e2e offline (fake CoinGecko + fake RPC) — tetapi record itu harus diberi
  label eksplisit sebagai **fixture/synthetic** di mana pun ia tampil, dan narasi demo
  tidak boleh menyebutnya hasil live. Alternatif ini tidak membutuhkan otorisasi baru
  (seam test sudah ada), tetapi nilainya sebagai bukti demo lebih rendah.

### Safety impact

- **Tidak ada perubahan kode.**
- Live run memakai kuota ±6 calls per analisis termasuk `/key` — dapat diabaikan terhadap
  500rb/bulan; QuotaGuard 80% sudah ada.
- Analyst key berakhir 31 Des 2026 — live run harus dilakukan sebelum tanggal itu
  (risiko jadwal R2 di rencana §11).
- **Tidak membuat** wallet, taker address, key Gemini, atau key Jupiter.
- **Tidak menyentuh** Trade Engine; **tidak ada transaksi** — analisis CLI hanya membaca
  data dan mencatat record.

### Risiko dan rollback

- **Risiko: Rendah (teknis).** Risiko proses: otorisasi live run tidak datang → demo
  memakai jalur fixture (alternatif di atas).
- **Rollback:** hapus salinan demo / file runtime yang dihasilkan
  (`state/analysis/*.jsonl` hasil demo, gitignored); tidak ada kode untuk di-revert;
  tidak menyentuh history commit.

### Test dan acceptance criteria

- (a) `GET /api/analysis/<runId demo>` mengembalikan 200 dengan status + alasan yang sama
  dengan output CLI.
- (b) Dashboard dengan `GUARDIAN_STATE_DIR=<salinan demo>` menampilkan record itu.
- (c) Tidak ada kunci di file mana pun yang dihasilkan.
- (Rencana §5.1 E-P0-4.)

### Hal yang tidak boleh disentuh

- **Seluruh source code, test, config, dan workflow** — lembar ini tidak mengubahnya.
- `state-demo/` asli (jangan jalankan server dengannya — lihat butir 4 di atas).
- Tidak ada pembuatan wallet/taker address/key; tidak ada transaksi.

### Estimasi pekerjaan

- **S (< 1 hari kerja)** — rencana §13; risiko teknis Rendah; risiko utama adalah
  otorisasi (bukan teknis).

### Keputusan yang membutuhkan persetujuan owner

- **DUA keputusan, keduanya wajib dijawab:**
  1. **"Gas P0-4?"** — otorisasi persiapan paket data demo (penyalinan state demo +
     pencatatan runId).
  2. **"Otorisasi satu live run demo (P0-3/C1) dengan Analyst key untuk token demo?"** —
     **WAJIB untuk jalur live.** Tanpa keputusan (2), lembar ini hanya boleh dijalankan
     pada jalur fixture (alternatif E-P0-4 di atas).
- Catatan: otorisasi live run di sini **BUKAN** otorisasi observasi P0 penuh — hanya satu
  run analisis CLI untuk token demo.
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 5 — P0-5: Label Demo vs Live (E-P0-5)

**Sumber:** rencana §5.1 E-P0-5, §7.2, §10 T9, §13, §14.

### Tujuan dan manfaat

Setiap permukaan memberi tahu penonton apakah yang dilihatnya demo/fixture atau live:
(a) section Decision Log menampilkan label "demo data (mock)" bila entri bermode `demo` /
`priceSource: "mock"`; (b) panel Analysis menampilkan label sumber record (live vs fixture);
(c) pill Radar sudah benar — dipertahankan, tidak diubah. Manfaat: menutup G-E10(a)(b) —
hari ini decision log mock dirender tanpa label, sehingga penonton dapat mengira data mock
sebagai data live bila narator tidak menjelaskannya.

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Diubah | `src/dashboard/site/app.js` | Label demo pada Log + panel Analysis |
| Diubah | `src/dashboard/site/index.html` | Elemen label |
| Dibuat | — (tidak ada file baru) | — |

### Perubahan teknis secara spesifik

1. Section Decision Log: tampilkan label "demo data (mock)" bila entri bermode `demo`
   atau `priceSource: "mock"`.
2. Panel Analysis: tampilkan label sumber record (live vs fixture).
3. Pill Radar **tidak diubah perilakunya** — hanya dipertahankan: snapshot →
   "SNAPSHOT — NOT LIVE FEED"; fixture → "ILLUSTRATIVE SNAPSHOT — NOT LIVE FEED";
   tidak ada data → "NO RADAR DATA".
4. Perubahan teks saja; tidak ada logika status baru.

### Dependency

- D3 (dashboard sudah ada) — selesai.
- **Tidak bergantung pada Lembar 1 (P0-1)**; paling baik dikerjakan setelah P0-1/2/3
  (di atas semua permukaan baru — rencana §14), tetapi dapat diotorisasi kapan saja.

### Safety impact

- Teks saja; **tidak menyentuh** safety gate, Privacy Guard, status backend, atau
  eksekusi. Justru meningkatkan kejujuran demo (mengurangi risiko penonton mengira
  fixture sebagai live).

### Risiko dan rollback

- **Risiko: Rendah.** Teks saja.
- **Rollback:** revert perubahan uncommitted di `app.js` dan `index.html`; tidak menyentuh
  history commit; jalankan ulang full suite (baseline 713 hijau).

### Test dan acceptance criteria

- (a) Dengan state demo, section Log menampilkan label demo.
- (b) Dengan state live (bila ada), label tidak muncul.
- (c) Pill Radar tidak berubah perilakunya (snapshot → "SNAPSHOT — NOT LIVE FEED";
  fixture → "ILLUSTRATIVE SNAPSHOT — NOT LIVE FEED"; tidak ada data → "NO RADAR DATA").
- (Rencana §10 T9.)

### Hal yang tidak boleh disentuh

- Pill Radar (perilaku); `src/server/*`; `src/analysis/*`; `src/agent/*`; `config/*`;
  tabel Radar; tidak ada perubahan pada data atau status.

### Estimasi pekerjaan

- **S (< 1 hari kerja)** — rencana §13; risiko teknis Rendah.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas P0-5?"** — otorisasi implementasi E-P0-5 saja, dengan file dan batasan di atas.
- Tidak ada keputusan owner tambahan untuk lembar ini.
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 6 — E1: Compare (E-P1-1)

**Sumber:** rencana §5.2 E-P1-1, §6 (G-9), §9 (AD-13), §10 T4, §13.

### Tujuan dan manfaat

`compare(mintA, mintB, amountUsdc?)` — kedua token dianalisis dengan window waktu yang
sama, timestamp fetch yang tercatat, jumlah USDC dan asumsi quote yang sama, aturan scoring
dan status yang sama; hasil menunjukkan perbedaan likuiditas, volume, momentum lintas pool,
risiko, quote + price impact, status masing-masing, dan bukti kunci yang membedakan; bila
tidak ada yang lolos, jawaban yang valid adalah "Belum ada satu pun yang layak dipantau" —
jangan pernah memaksa pemenang. Manfaat: menutup G-E6 — §9/AD-13 adalah bagian P4 yang
belum ada; hari ini `compare_tokens` di registry hanya membandingkan dua token dari snapshot
Radar (field-per-field, tidak pernah menyatakan pemenang), bukan dua analisis segar dengan
window/amount/aturan yang sama.

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Dibuat | `src/analysis/compare.ts` | `compare(mintA, mintB, amountUsdc?)` (§9, AD-13) |
| Dibuat | `tests/compare.test.ts` | Unit + kasus tidak-ada-pemenang |
| Diubah | — (tidak ada file runtime yang diubah) | Memakai `src/analysis/analyze.ts` dua kali (**tidak diubah**) |
| — | UI: CLI dulu (`compare` command) | Route `POST /api/compare` + tombol UI adalah **P2 (E-P2-1), bukan bagian lembar ini** |

### Perubahan teknis secara spesifik

1. Fungsi baru `compare` di `src/analysis/compare.ts` yang memanggil `analyzeToken` dua
   kali (satu per token) dengan parameter window/amount yang sama.
2. Hasil membandingkan: likuiditas, volume, momentum lintas pool, risiko, quote +
   price impact, status masing-masing, dan bukti kunci yang membedakan.
3. Bila kedua token tidak lolos, hasil menyatakan "Belum ada satu pun yang layak dipantau"
   — tidak ada pemenang yang dipaksa.
4. UI pada lembar ini hanya CLI (`compare` command). Route HTTP + tombol dashboard adalah
   P2 dan **tidak** dikerjakan di lembar ini.

### Dependency

- B4 + C2 (selesai).
- **Tidak menunggu D1–D3** (G-9: E1 paralel dengan D) dan **tidak bergantung pada P0** —
  lembar ini dapat dimulai sejak B4/C2 selesai, independen dari Lembar 1–5.
- E2 (Lembar 7) bergantung pada lembar ini — urutan tidak boleh dibalik (rencana §14).

### Safety impact

- Fungsi baru murni analisis; **tidak menyentuh** Trade Engine, signing, eksekusi, atau
  approval; `analyze.ts` tidak diubah.
- Jalur quote tidak berubah — tetap digating G-C7 (`jupiterTaker: null` → quote tidak
  berjalan); lembar ini tidak mengaktifkan quote live.
- Tidak ada route HTTP baru; tidak ada perubahan config.

### Risiko dan rollback

- **Risiko: Rendah.** Fungsi baru di atas pipeline yang sudah diuji.
- **Rollback:** hapus file baru `src/analysis/compare.ts` dan `tests/compare.test.ts`;
  tidak menyentuh history commit; jalankan ulang full suite (baseline 713 hijau).

### Test dan acceptance criteria

- (a) Kedua token memakai window/amount yang sama (dibuktikan timestamp + parameter).
- (b) Tidak ada pemenang yang dipaksa (kedua token tidak lolos → jawaban "Belum ada satu
  pun yang layak dipantau").
- (c) Perbedaan bukti ditampilkan.
- (d) Suite 713 (baseline laporan) tetap hijau + test baru.
- (Rencana §10 T4.)

### Hal yang tidak boleh disentuh

- `analyze.ts` dan seluruh file runtime lain; `src/server/*` (tidak ada route baru);
  `src/dashboard/*` (tidak ada tombol UI di lembar ini); `src/agent/*`; `config/*`;
  `state-demo/*`; spesifikasi dan rencana.

### Estimasi pekerjaan

- **M (1–2 hari kerja)** — rencana §13; risiko teknis Rendah.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas E1?"** — otorisasi implementasi E-P1-1 saja, dengan file dan batasan di atas.
- Catatan: E1 sudah didefinisikan di P0 plan §4, tetapi itu **BUKAN** otorisasi tahap ini —
  otorisasi tahap tetap diperlukan per §12 rencana.
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 7 — E2: Regression 8 kasus (E-P1-2)

**Sumber:** rencana §5.2 E-P1-2, §10.3 (§13.1), §12 (RO-11), §13, §14.

### Tujuan dan manfaat

Produksi dataset + expected outcome untuk §13.1. Cakupan lembar ini: kasus 1–5 dan 7–9
(**8 kasus**). Kasus 6 (LAYAK DIPANTAU) **dicatat sebagai tidak dapat lolos** sampai RO-01
diputuskan — test menegaskan LAYAK DIPANTAU **tidak tercapai** (bukan test yang di-skip
diam-diam). Manfaat: menutup G-E7 — tanpa baseline, kebenaran status + precedence AD-17
hanya dibuktikan oleh test unit per komponen, bukan oleh dataset end-to-end. Dataset ini
**adalah** deliverable RO-11.

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Dibuat | `tests/analysis-baseline/` (direktori dataset) | Dataset fixture + expected outcome §13.1 |
| Dibuat | `tests/analysis-baseline.test.ts` | Menjalankan seluruh baseline |
| Diubah | — (tidak ada file runtime yang disentuh) | **Lembar ini tidak mengubah satu file runtime pun** |

Sumber dataset: fixture Gate 3 (6 token nyata, coverage 61,1%) + kasus sintetis untuk
kondisi yang tidak ada di fixture.

### Perubahan teknis secara spesifik

1. Produksi dataset fixture + expected outcome untuk kasus 1–5 dan 7–9 dari §13.1.
2. Kasus 6 diproduksi sebagai **kasus negatif yang terdokumentasi** ("tidak dapat lolos —
   RO-01"), bukan sebagai kasus yang dilewati diam-diam.
3. Test `tests/analysis-baseline.test.ts` menjalankan seluruh baseline terhadap
   `analyzeToken`/`decideStatus` yang sudah ada (tidak diubah).
4. Kasus sintetis didokumentasikan sumbernya (fixture nyata vs sintetis).

### Dependency

- B3, C2, **E1 (Lembar 6)** — E2 memakai compare untuk kasus perbandingan.
- **JANGAN kerjakan E2 sebelum E1** (rencana §14: urutan tidak boleh dibalik).
- RO-11 — dataset ini adalah deliverable RO-11 (lihat bagian keputusan di bawah).

### Safety impact

- Hanya test + data; **tidak menyentuh file runtime apa pun** — nol risiko regresi runtime.
- **Tidak menyentuh** safety gate, approval, eksekusi, atau quote.
- **Tidak memutuskan RO-01** — kasus 6 tetap menunggu RO-01 (keputusan terpisah, tidak
  diputuskan di lembar ini).

### Risiko dan rollback

- **Risiko: tidak ada risiko regresi runtime** (hanya test + data). Risiko proses: dataset
  tidak mewakili kondisi nyata — mitigasi: pakai fixture nyata + sintetis yang
  didokumentasikan sumbernya.
- **Rollback:** hapus direktori `tests/analysis-baseline/` +
  `tests/analysis-baseline.test.ts`; suite kembali ke baseline; tidak menyentuh history
  commit.

### Test dan acceptance criteria

- (a) 8/9 kasus §13.1 tercakup dan lolos.
- (b) Kasus 6 tercakup sebagai "tidak dapat lolos" dengan alasan RO-01 yang eksplisit.
- (c) Semua 4 status tercakup di dataset (LAYAK DIPANTAU tercakup sebagai kasus negatif).
- (d) Kasus tumpang tindih AD-17 lolos: data kritis kurang + risiko kritis →
  DATA BELUM CUKUP (bukan SKIP); mcap null + deviasi > 3% → DATA BELUM CUKUP.
- (Rencana §10 T4, §10.3.)

### Hal yang tidak boleh disentuh

- **SELURUH file runtime** (`src/*`, `config/*`); workflow; `state-demo/*`; spesifikasi
  v1.4; P0 plan v1.1; Stage C plan v1.2; seluruh dokumen rencana Stage A–D.
- Tidak ada perubahan pada `decideStatus`, `analyzeToken`, atau threshold apa pun untuk
  membuat kasus lolos.

### Estimasi pekerjaan

- **M–L** — rencana §13 (pekerjaannya adalah produksi dataset, bukan kode; L bila dataset
  harus mencakup kondisi sintetis yang luas); risiko runtime Rendah.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas E2?"** — otorisasi produksi dataset + test baseline untuk 8 kasus.
- **Ya, sebagian:** RO-11 adalah "dataset harus diproduksi" — pekerjaan ini memproduksinya,
  jadi otorisasi lembar ini sekaligus **menutup RO-11 untuk 8 kasus**; kasus 6 tetap
  menunggu RO-01 (keputusan terpisah, tidak diputuskan di lembar ini).
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 8 — E3: Acceptance checklist (E-P1-6)

**Sumber:** rencana §5.2 E-P1-6, §10.3, §8 Langkah 5, §13, §14.

### Tujuan dan manfaat

Jalankan §13 item 1–18 satu per satu terhadap build demo dan **catat hasilnya** (lolos /
tidak dapat diuji + alasan yang jelas — mis. item yang membutuhkan LAYAK DIPANTAU tidak
dapat lolos sampai RO-01 diputuskan), plus smoke test browser alur demo end-to-end.
Manfaat: E3 sebagai pemeriksaan akhir (AD-15) — tanpa catatan, "demo acceptance" hanya
klaim. Lembar ini adalah bukti penerimaan, bukan klaim.

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Dibuat (output) | Laporan E3 — checklist §13 1–18 yang terisi | Dokumen laporan, terpisah dari rencana ini, di luar repo |
| Dibuat/diubah (kode) | — (tidak ada file runtime) | **Lembar ini tidak mengubah satu baris kode pun** |

### Perubahan teknis secara spesifik

1. Jalankan checklist §13 item 1–18 terhadap build demo, satu per satu.
2. Catat hasil per item: lolos / tidak dapat diuji + alasan yang jelas.
3. Jalankan smoke test browser alur demo end-to-end (§9) dan catat hasilnya.
4. Bila checklist menemukan defect, defect itu **dicatat** — perbaikannya adalah otorisasi
   terpisah, bukan bagian lembar ini.

### Dependency

- D3, E-P0-1 s.d. E-P0-5, E-P1-1 (Lembar 6), E-P1-2 (Lembar 7).
- **TERAKHIR: memeriksa semua yang sudah dibangun.** Tidak boleh dikerjakan sebelum
  P0 + E1 + E2 selesai.

### Safety impact

- Pemeriksaan saja; **tidak mengubah** kode, config, atau safety gate; **tidak menyentuh**
  eksekusi; **tidak memutuskan** apa pun.
- Aturan penerimaan E3 (AD-15): item yang tidak dapat lolos karena RO yang terbuka dicatat
  sebagai "tidak dapat diuji — [RO]", **bukan** sebagai gagal dan **bukan** sebagai lolos.

### Risiko dan rollback

- **Risiko: Rendah** (pemeriksaan saja).
- Tidak ada perubahan untuk di-rollback (hanya laporan).
- Risiko proses: checklist menemukan defect → perbaikan butuh otorisasi terpisah (bukan
  bagian lembar ini).

### Test dan acceptance criteria

- Checklist §13 1–18 terisi (lolos / tidak dapat diuji + alasan).
- Alur demo §12 dapat diikuti dari awal sampai akhir.
- Smoke browser hijau.
- (Rencana §10.3.)

### Hal yang tidak boleh disentuh

- **Seluruh source code, test, config, dan workflow** — tidak ada perbaikan defect di
  lembar ini.
- Tidak ada perubahan pada threshold, status, atau gate untuk membuat checklist lolos.

### Estimasi pekerjaan

- **S–M** — rencana §13; risiko Rendah.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas E3?"** — otorisasi menjalankan + mencatat checklist penerimaan.
- Catatan: otorisasi E3 **BUKAN** persetujuan bahwa demo lolos — hasilnya dicatat apa
  adanya (lolos / tidak dapat diuji + alasan).
- **TANPA persetujuan ini, item tidak dimulai.**

---

## Lembar 9 — Rekaman ulang demo maksimal 3 menit

**Sumber:** rencana §15 butir 5, §9 (storyboard), §14 ("jangan merekam video demo sebelum
checklist E3"), §8 Langkah 5.

### Tujuan dan manfaat

Rekam ulang video demo terhadap alur §9 (**≤ 3 menit**), menggantikan video 2:49 yang
direkam 3 Des 2026 (`~/workspace/long-tail/guardian-demo-video-2026-12-03.mp4`, 4,7 MB).
Video lama tidak menunjukkan alur end-to-end karena integrasi itu belum ada saat direkam.
Manfaat: video adalah bukti demo yang akan diserahkan (syarat submit: demo video ≤ 3 menit,
dapat dilihat siapa pun dengan link) — direkam dari demo yang sudah diterima E3, bukan
dari demo yang belum teruji.

### File yang akan dibuat/diubah

| Jenis | File | Keterangan |
|---|---|---|
| Dibuat | File video baru (lokal, di luar repo, di `~/workspace/long-tail/`) | Rekaman baru terhadap alur §9 |
| Diubah | — (tidak ada file repo yang dibuat/diubah) | Video lama dipertahankan sampai video baru diterima |

### Perubahan teknis secara spesifik

1. Rekam alur §9 langkah 1–8 dari demo lokal (server `127.0.0.1:3100`, engine rules,
   demo mode on): Radar → klik Analyze SI → panel Strategies (TUNGGU + alasan) → AI Chat
   ("Why is SI TUNGGU?", penolakan JUP exit, analisis dengan nominal → DATA BELUM CUKUP
   AD-20) → panel Trade Engine → uji penolakan "Buy SI for me" (ACTION_REFUSAL).
2. Narasi menjelaskan keterbatasan dengan jujur: status TUNGGU / DATA BELUM CUKUP dengan
   alasan, tanpa quote live, Rules Fallback.
3. Token demo: SI (`DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP`), composite tertinggi
   (89,1), INVESTIGATE — sesuai rencana §9.1.
4. Durasi ≤ 3 menit (180 detik).

### Dependency

- Lembar 1–5 (P0) selesai; Lembar 8 (E3, checklist) **hijau** — **JANGAN merekam
  sebelum checklist E3** (rencana §14).
- Lembar 6 (E1) dan Lembar 7 (E2) direkomendasikan sudah selesai (scope minimum) tetapi
  bukan syarat keras video.

### Safety impact

- **Tidak ada kode; tidak ada transaksi live; tidak ada signing.**
- Tidak ada kunci di layar, di log, atau di respons yang terekam.
- Label demo/live harus terlihat di video; fixture tidak disebut live.
- **Review dan upload video adalah keputusan owner TERPISAH** — lembar ini hanya
  otorisasi perekaman.

### Risiko dan rollback

- **Risiko: Rendah.** Risiko proses: video direkam dari demo yang belum diterima → harus
  direkam ulang (mitigasi: rekam setelah E3).
- **Rollback:** hapus file video baru; video lama 3 Des tetap ada sebagai fallback.

### Test dan acceptance criteria

- Durasi ≤ 3 menit.
- Mengikuti urutan §9 langkah 1–8.
- Menampilkan status TUNGGU / DATA BELUM CUKUP dengan alasan.
- Menampilkan satu kasus penolakan yang jelas (AD-20, atau penolakan JUP exit, atau
  ACTION_REFUSAL).
- Tidak ada transaksi live yang terlihat.
- Label demo/fixture terlihat; tidak ada kunci yang terlihat.

### Hal yang tidak boleh disentuh

- **Seluruh repo** — tidak ada file repo yang diubah di lembar ini.
- Video lama tidak dihapus sebelum video baru diterima.
- Tidak ada upload/publikasi di lembar ini (keputusan terpisah).

### Estimasi pekerjaan

- **S — estimasi reviewer** (satu sesi perekaman + peninjauan); rencana **tidak memberi
  angka** untuk item ini, jadi angka ini bukan angka rencana.

### Keputusan yang membutuhkan persetujuan owner

- **"Gas rekam ulang video?"** — otorisasi perekaman ulang saja.
- **Review dan upload video adalah keputusan terpisah** — bukan bagian lembar ini.
- **TANPA persetujuan ini, item tidak dimulai.**

---

## B. Rekomendasi urutan implementasi

Urutan ini diturunkan dari rencana §8 (Langkah 0–6) dan §14, dan meminimalkan pekerjaan
yang terbuang serta memastikan keputusan yang memblokir dibuat **sebelum** tahap yang
membutuhkannya dimulai. Setiap langkah adalah persetujuan terpisah.

| Urutan | Lembar / langkah | Alasan urutan |
|---|---|---|
| 0 | **Reproduksi baseline** (prasyarat, bukan lembar) | Tanpa baseline terverifikasi (build + typecheck + `npm test` — harapkan 713/713), tidak ada yang dapat membuktikan regresi. Bila berbeda, STOP dan laporkan — jangan mulai coding di atas baseline yang tidak terverifikasi. |
| 1 | **Lembar 3 — P0-3** (never-analyzed) | Terkecil, tanpa dependensi UI; membuka jalan bagi P0-2. |
| 2 | **Lembar 2 — P0-2** (panel Strategies) | Memakai data yang sudah ada; menjadi target render P0-1. |
| 3 | **Lembar 1 — P0-1** (Analyze trigger) | Membutuhkan panel P0-2; inilah yang membuat demo berfungsi. |
| 4 | **Lembar 5 — P0-5** (pelabelan) | Di atas semua permukaan baru; murah bila dikerjakan setelahnya, mahal bila diulang. |
| 5 | **Lembar 4 — P0-4** (paket data demo) | Paralel dengan 1–4, tetapi **hasilnya** (record live) baru dapat dipakai setelah otorisasi run; bila otorisasi belum ada, demo memakai fixture dan lembar ini ditandai menunggu. |
| 6 | **Lembar 6 — E1** (compare) | Paralel dengan P0 (G-9) — sebenarnya sudah dapat dimulai sejak B4/C2 selesai; tidak menunggu P0. |
| 7 | **Lembar 7 — E2** (baseline) | Membutuhkan E1 (kasus perbandingan) + B3/C2; dataset adalah RO-11. |
| 8 | **Lembar 8 — E3** (checklist) | Terakhir: memeriksa semua yang sudah dibangun. |
| 9 | **Lembar 9 — Video** | Setelah checklist E3 hijau; video yang direkam dari demo yang belum diterima harus direkam ulang. |

**Yang tidak boleh dibalik (rencana §14):** jangan mengerjakan E2 sebelum E1 (E2 memakai
compare untuk kasus perbandingan); jangan mengerjakan panel Trade Engine sebelum P0 (berebut
`app.js` tanpa alasan — panel itu P1, bukan bagian matriks ini); jangan merekam video demo
sebelum checklist E3.

**Jadwal vs deadline (rencana §13):** bila otorisasi Langkah 1 (P0) datang 4–5 Des, P0 dapat
selesai ~6–7 Des; E1/E2 ~9–11 Des; checklist E3 + rekaman video demo ~12–14 Des; buffer
15 Des untuk submit. Bila otorisasi tertunda melewati ~10 Des, scope minimum menyusut ke P0
saja (Lembar 1/2/3/5 + jalur fixture Lembar 4) — demo tetap berfungsi, hanya tanpa compare
dan tanpa baseline formal.

---

## C. Tabel dependency / independensi

| Lembar | Dapat dikerjakan independen? | Menunggu apa | Catatan |
|---|---|---|---|
| 1 — P0-1 | **Tidak** | Lembar 2 (P0-2, target render) | Dapat diotorisasi bersama Lembar 2; jangan dikerjakan sebelum panel ada. |
| 2 — P0-2 | **Ya** | Hanya D1 (selesai) | Nilai penuh terlihat bersama Lembar 1. |
| 3 — P0-3 | **Ya** | Hanya D1 (selesai) | Paling independen di P0. |
| 4 — P0-4 | **Ya (paralel)** | Otorisasi live run (P0-3/C1), bukan lembar lain | Tanpa otorisasi run, jalankan jalur fixture. |
| 5 — P0-5 | **Ya** | Hanya D3 (selesai) | Paling baik setelah Lembar 1/2/3, tetapi dapat diotorisasi kapan saja. |
| 6 — E1 | **Ya** | Hanya B4 + C2 (selesai); paralel dengan P0 (G-9) | Tidak menunggu P0. |
| 7 — E2 | **Tidak** | Lembar 6 (E1) | E2 memakai compare untuk kasus perbandingan. |
| 8 — E3 | **Tidak** | Lembar 1–5 + Lembar 6 + Lembar 7 | Terakhir; memeriksa semuanya. |
| 9 — Video | **Tidak** | Lembar 8 (E3 hijau) | Jangan merekam sebelum checklist E3. |

**Yang dapat diotorisasi paralel (tidak saling menunggu):** Lembar 2, Lembar 3, Lembar 5,
Lembar 4 (jalur fixture), dan Lembar 6 — kelimanya hanya bergantung pada pekerjaan Stage
A–D yang sudah selesai, bukan pada satu sama lain. Lembar 1 menunggu Lembar 2; Lembar 7
menunggu Lembar 6; Lembar 8 menunggu semuanya; Lembar 9 menunggu Lembar 8.

---

## Penutup

Demo yang dihasilkan dari kesembilan lembar ini adalah demo **fixture-first dan jujur
tentang keterbatasannya**: status TUNGGU / DATA BELUM CUKUP yang dapat dijelaskan, satu
kasus penolakan yang jelas, Rules Fallback yang diberi label, dan tidak satu pun transaksi
live. Yang secara eksplisit **tidak** termasuk dalam matriks ini (dan tidak diotorisasi oleh
jawaban apa pun di dokumen ini): live quote (G-C7/RO-08), live Gemini (key belum ada),
LAYAK DIPANTAU (menunggu RO-01/RO-02), Pages deployment (RO-09), layout 7 tab (E-P2-2),
Meme Intelligence / Topic Intelligence, perbaikan F-A2–F-A6, micro-swap live, commit/push,
dan pembuatan wallet/taker address/key apa pun.

---

*Akhir dokumen. Dokumen ini adalah matriks keputusan read-only. Tidak ada implementasi
Stage E yang dimulai dari dokumen ini. Setiap lembar membutuhkan otorisasi owner yang
terpisah dan eksplisit sebelum pekerjaan dimulai.*

# GUARDIAN AI v2 — RENCANA IMPLEMENTASI P0-5b: Explicit Record Provenance (`origin`)

**Tanggal:** 4 Desember 2026
**Repository:** `Gorustt/long-tail-rebalancer`, branch `main`
**Baseline yang dikutip:** HEAD `08bfeaf18b492db050ddbec630eead942c69b8bf`, build + typecheck exit 0,
full suite **715 pass / 0 fail / 0 skip, 17 suites** (terverifikasi 2026-12-04 ~10:57 WIB).
**Status:** RENCANA DIREVISI — DESIGN APPROVED WITH REQUIRED CORRECTIONS (owner, 2026-12-04).
**BELUM ADA izin implementasi.** Dokumen ini tidak mengubah satu baris kode pun.
Implementasi butuh otorisasi terpisah.

**Riwayat revisi:** v1 (2026-12-04 ~11:05 WIB) → v2 (2026-12-04, revisi ini).
Perubahan v2 terhadap v1 — semuanya berasal dari koreksi wajib owner 2026-12-04:
(a) mekanisme origin menjadi deklarasi eksplisit `ServerDeps.analyzeOrigin` (tanpa default,
tanpa inferensi dari injeksi); (b) label legacy diputuskan: tampilkan `Origin unknown`;
(c) adendum spesifikasi dibuat terpisah (file §1 butir 14); (d) tipe dipisah — record yang
dapat dibaca (origin opsional) vs. input record baru (origin wajib) — dan bila origin tidak
dideklarasikan pada jalur penulisan baru, fail closed. Aturan draf v1 yang dicabut
dicatat eksplisit sebagai SUPERSEDED di §4.2 agar tidak dihidupkan kembali.

## 0. Ringkasan keputusan desain (owner, 2026-12-04)

P0-5 item (b) — label sumber record di panel Analysis (live vs fixture) — terblokir karena
tidak ada field pada `AnalysisRecord` yang dapat mendukung vonis live-vs-fixture
(verifikasi 2026-12-04: `source` bernilai `'coingecko-pro'` untuk record live MAUPUN fixture;
endpoint sama-sama terlihat live; `GET /api/analysis/:runId` mengembalikan record telanjang).
Owner memilih opsi (ii): **explicit record provenance**.

Aturan desain yang disetujui (mengikat untuk implementasi):

1. Tambahkan field `origin` pada `AnalysisRecord`; nilai yang diizinkan hanya `'live'` atau `'fixture'`.
2. Origin diteruskan secara eksplisit ke jalur penulisan AnalysisRecord lewat deklarasi
   `ServerDeps.analyzeOrigin`. Jangan menyimpulkan origin dari keberadaan dependency
   injection, `source`, endpoint, server mode, atau kondisi lingkungan lainnya.
3. Fixture seeders/tests menulis `'fixture'`; record dari jalur live menulis `'live'` —
   keduanya lewat deklarasi eksplisit, bukan default implisit.
4. Dashboard hanya menampilkan label berdasarkan field `origin` yang tersimpan.
5. Dashboard TIDAK BOLEH menyimpulkan origin dari `source`, endpoint, URL, atau mode server.
6. Record lama tanpa field `origin` diperlakukan sebagai **`unknown`** dan ditampilkan sebagai
   **`Origin unknown`** — jangan ditebak live, jangan ditebak fixture, jangan pakai
   `source: coingecko-pro` sebagai bukti, jangan pakai mode server saat ini untuk
   mengklasifikasikan record historis.
7. Pisahkan tipe record yang dapat dibaca (origin opsional, menerima legacy) dari tipe input
   record baru (origin wajib). Bila origin tidak dideklarasikan pada jalur penulisan baru,
   **fail closed** — jangan gunakan default live atau fixture secara implisit.
8. Adendum spesifikasi dibuat terpisah untuk Spec v1.4 §3.9 (dokumen
   `guardian-ai-v2-technical-specification-v1-4-addendum-p0-5b-origin-2026-12-04.md`,
   di samping baseline di `~/workspace/long-tail/`); dokumen baseline v1.4 tidak diubah.

**Batasan rencana ini:** tidak mencakup live analysis, live API request, Trade Engine, quote,
signing, execution, wallet, taker address, safety configuration, perubahan chat, atau commit/
push/deploy. Semua itu tetap butuh otorisasi terpisah.

---

## 1. File yang akan diubah

| # | File | Perubahan | Alasan |
|---|---|---|---|
| 1 | `src/analysis/history.ts` | (a) `AnalysisRecord` (baca) dengan `origin?: 'live' \| 'fixture'` + tipe input baru `NewAnalysisRecord` dengan `origin` wajib (lihat §3.1); (b) `RECORD_FIELDS` tambah `'origin'`; (c) `validateRecord` (jalur tulis) MEWAJIBKAN origin | Type split + allowlist + validator. Tanpa (b), `serializeRecord` akan **membuang `origin` diam-diam** (ia hanya menulis field allowlist) — ini jebakan paling berbahaya di rencana ini |
| 2 | `src/analysis/analyze.ts` | (a) `AnalyzeOptions.origin: 'live' \| 'fixture'` WAJIB (tanpa default); (b) literal record di fungsi dalam `record()` (baris 216) tambah `origin: opts.origin` | Satu-satunya tempat penulisan record live. Semua jalur hasil (gagal validasi, gagal fetch, sukses) mengalir lewat fungsi `record()` yang sama, jadi satu baris ini menutup semua jalur |
| 3 | `src/server/routes.ts` | (a) `ServerDeps` tambah `analyzeOrigin: 'live' \| 'fixture'` (wajib); (b) `handleAnalyze` meneruskan `deps.analyzeOrigin` ke `analyzeToken`; (c) guard defensif: bila `analyzeOrigin` undefined saat runtime → 500 sebelum `analyzeToken` dipanggil | Route adalah satu-satunya pemanggil `analyzeToken` yang punya seam injeksi test; guard menutup pemanggil JS / drift masa depan |
| 4 | `src/server/api.ts` | Tambah `analyzeOrigin: 'live' \| 'fixture'` (wajib) ke `GuardianServerOptions` + `ServerDeps`; `createGuardianServer` tidak memberi default — konstruksi tanpa deklarasi gagal | Passthrough; tanpa ini `routes.ts` tidak bisa menerima deklarasi dari test maupun dari `main.ts` |
| 5 | `src/server/main.ts` | Konstruksi server produksi meneruskan `analyzeOrigin: 'live'` secara eksplisit | Deklarasi eksplisit jalur produksi — tidak ada default implisit |
| 6 | `src/dashboard/site/app.js` | `renderStrategiesRecord`: baca `record.origin`, tulis ke elemen label baru | Satu-satunya tempat label sumber ditampilkan |
| 7 | `src/dashboard/site/index.html` | Elemen label baru di `#section-strategies` (mis. `<p>Source: <span id="strat-origin">…</span></p>`) | Elemen yang ditulis `app.js` |
| 8 | `tests/analysis-history.test.ts` | Test baru §5.1; factory `record()` (baris 41) tambah `origin: 'fixture'` di literal dasar | Factory ini membangun record fixture |
| 9 | `tests/backend-analyze-e2e.test.ts` | Test baru §5.2 (direvisi); jalur e2e mendeklarasikan `analyzeOrigin: 'fixture'` eksplisit di konstruksi server | Jalur kritis: fake RPC + fake CoinGecko + `analyzeToken` asli |
| 10 | `tests/backend-api.test.ts` | Factory `rec` (baris 54) tambah `origin: 'fixture'`; test 429 baru P0-3 (baris 272) tetap valid — record-nya fixture; helper `startServer` meneruskan `analyzeOrigin` | Factory ini membangun record fixture; helper membangun server |
| 11 | `tests/tool-registry.test.ts` | Factory `record()` (baris 110) tambah `origin: 'fixture'` | Factory ini membangun record fixture |
| 12 | `tests/chat-*.test.ts` (`chat-context`, `chat-engine`, `chat-gemini`, `chat-rules`) | Factory `storedRecord()` / sejenis tambah `origin: 'fixture'` | Factory ini membangun record fixture untuk konteks/engine chat |
| 13 | Smoke script `/tmp/p05-smoke.cjs` (harness, bukan repo) | Seeder record tambah `origin: 'fixture'`; tambah cek label §5.4 | Seeder saat ini menulis record tanpa origin → panel akan menampilkan `Origin unknown` setelah label ada; cek baru membuktikan ketiga label |
| 14 | (Dokumen, dibuat bersama revisi ini) `~/workspace/long-tail/guardian-ai-v2-technical-specification-v1-4-addendum-p0-5b-origin-2026-12-04.md` | Adendum terpisah untuk Spec v1.4 §3.9: aturan origin, kompatibilitas legacy, API additive field, perilaku dashboard | Bukan file implementasi. Baseline v1.4 tidak disentuh (SHA-256 `c314f9af…e7efc` — diverifikasi sebelum penulisan adendum) |

**TIDAK disentuh:** `src/analysis/strategies.ts`, `quote.ts`, `deviation.ts`, `config/*`,
`src/agent/*`, `src/chat/*` (chat tidak butuh origin — lihat §6.2), `src/server/tools.ts`
(record mengalir apa adanya lewat tool; tidak ada perubahan tool), Trade Engine, safety config,
workflow.

**Estimasi:** S (< 1 hari kerja). Risiko teknis: Rendah, kecuali aturan penentuan origin (§4.2)
yang harus tepat — salah di sana berarti label bohong, dan itu justru yang dilarang owner.

---

## 2. Strategi kompatibilitas record lama

**Prinsip: tidak ada migrasi, tidak ada backfill, tidak ada tebakan.**

| Aspek | Aturan |
|---|---|
| Type (baca) | `origin?: 'live' \| 'fixture'` — **opsional**. Record lama (tanpa field) tetap valid secara type maupun runtime |
| Type (tulis) | `NewAnalysisRecord` mewajibkan `origin` (lihat §3.1). `appendAnalysis` menerima tipe input ini — record baru tanpa origin tidak lolos compile |
| Validator (tulis) | `validateRecord` (history.ts, dipanggil hanya oleh `appendAnalysis`) **MEWAJIBKAN** origin: nilai di luar `'live'`/`'fixture'` — termasuk ketiadaan field — ditolak dengan `INVALID_RECORD`, dan tidak ada yang tertulis |
| Validator (baca) | `parseRecordLine` **tidak** memanggil validator dan hanya mensyaratkan `runId` + `mint` berupa string — tidak berubah. Record lama ter-parse dengan `origin === undefined` |
| Serializer | `RECORD_FIELDS` tambah `'origin'`; loop yang ada sudah melewati `undefined`, jadi record lama terserialisasi persis seperti sebelumnya (tanpa field `origin`) |
| Klasifikasi | `origin === undefined` (atau nilai lain yang lolos dari data lama yang korup) → **`unknown`**, ditampilkan sebagai `Origin unknown`. Tidak ada kode yang menulis `'live'` atau `'fixture'` ke record lama, di disk maupun di memori |
| Retensi | Tidak berubah: 30 hari, prune tiap write, antrean serial yang sama |
| Backfill | **Dilarang.** Menulis origin ke record lama berarti menebak asal-usulnya dari `source`/endpoint/mode server — tepat yang dilarang keputusan desain butir 6 |

**Penegakan dipisah dengan sengaja:** syarat "origin wajib" hidup di **jalur tulis**
(`appendAnalysis` + `validateRecord` + tipe input), sedangkan toleransi "tanpa origin"
hidup di **jalur baca** (`parseRecordLine` + tipe `AnalysisRecord`). Satu validator yang
dipakai kedua jalur akan memecahkan salah satunya — karena itu pemisahan tipe di §3.1
bukan kosmetik, melainkan syarat agar kedua aturan owner (butir 4) bisa berlaku bersamaan.

**Konsekuensi yang diterima owner:** semua record yang sudah tersimpan sebelum implementasi ini
(termasuk record fixture smoke P0-2/P0-5 dan record e2e yang sudah ada) akan tampil sebagai
`Origin unknown` sampai record baru ditulis dengan origin. Itu benar, bukan cacat: asal-usul
mereka memang tidak tercatat.

---

## 3. Perubahan type/schema

### 3.1 Dua tipe: yang dapat dibaca vs. input record baru (history.ts, `AnalysisRecord` baris 57)

```ts
/** Record yang dapat DIBACA (termasuk legacy): origin opsional. */
export interface AnalysisRecord {
  // ... field yang ada, tidak berubah ...
  /** Provenance eksplisit (P0-5b). 'live' = ditulis jalur analisis live;
      'fixture' = ditulis seeder/test/smoke. Absen = 'unknown' (record lama). */
  origin?: 'live' | 'fixture';
  // ... field yang ada, tidak berubah ...
}

/** Input record BARU (jalur tulis): origin WAJIB. */
export type NewAnalysisRecord = Omit<AnalysisRecord, 'origin'> & {
  origin: 'live' | 'fixture';
};
```

`appendAnalysis(record: NewAnalysisRecord, ...)` — titik masuk tulis menerima tipe input.
Semua pembaca (`findAnalysisByRunId`, `findLatestAnalysisByMint`, `parseRecordLine`)
tetap mengembalikan `AnalysisRecord`. Bila implementer lebih suka nama antarmuka eksplisit
(`AnalysisRecordInput`), itu diterima — yang mengikat adalah pemisahannya, bukan namanya.
(Nama `NewAnalysisRecord` dipakai di rencana ini agar konsisten dengan pola penamaan
`AppendResult` yang sudah ada di modul yang sama.)

### 3.2 `RECORD_FIELDS` (history.ts, baris 85)

Tambah `'origin'` ke allowlist. **Wajib** — `serializeRecord` membuang field di luar allowlist
tanpa peringatan. Bila langkah ini tertinggal, semua test write akan hijau di memori tetapi
record di disk tetap tanpa origin, dan dashboard akan menampilkan `Origin unknown` untuk
record baru. Test §5.1 butir 5 secara khusus menangkap kegagalan ini (append lalu baca ulang
dari disk, bukan dari objek di memori).

### 3.3 `validateRecord` (history.ts, baris 163) — jalur tulis, MEWAJIBKAN origin

Tambah satu klausa, setelah cek `quote`:

```ts
if (record.origin !== 'live' && record.origin !== 'fixture') {
  throw new AnalysisError('INVALID_RECORD', `analysis record must declare a valid origin ('live' | 'fixture')`);
}
```

Klausa ini berjalan di **jalur tulis saja** (`appendAnalysis` memanggil `validateRecord`).
Klausa ini TIDAK boleh diterapkan pada parsing baca — record legacy tanpa origin harus
tetap ter-parse (lihat §2, baris "Validator (baca)"). `SENSITIVE_KEYS` tidak berubah
(`origin` bukan data sensitif).

**Koreksi terhadap draf rencana v1:** draf awal membuat origin opsional di validator
("tolak bila ada tetapi di luar dua nilai; tidak mewajibkan"). Koreksi owner butir 4
mewajibkan origin pada jalur tulis. Aturan v1 itu SUPERSEDED dan tidak boleh dipakai.

### 3.4 Versi skema

**Tidak ada bump versi.** Analysis History tidak punya `HISTORY_SCHEMA_VERSION`
(itu milik Radar History di `src/intelligence/history.ts`, bukan modul ini). Field ini
aditif dan opsional di sisi baca, sehingga kompatibel-mundur secara konstruksi: writer lama
tidak mengenalnya, reader baru mentoleransinya, reader lama mengabaikannya (JSONL + allowlist
di sisi tulis; parse lenien di sisi baca). Bila owner suatu saat menginginkan penanda
versi eksplisit untuk riwayat analisis, itu keputusan skema terpisah — bukan bagian
rencana ini. Spec v1.4 §3.9 mencantumkan field *minimum*; `origin` adalah tambahan di
luar minimum, jadi tidak melanggar spec — adendum terpisah (§1 butir 14) mencatatnya.

---

## 4. Semua jalur penulisan record live dan fixture

### 4.1 Peta jalur (lengkap — tidak ada jalur keempat)

Semua penulisan record analisis mengalir lewat **satu funnel**: fungsi dalam `record()`
di `analyzeToken` (analyze.ts baris 216) → `appendAnalysis` (history.ts).
Satu-satunya penulisan lain adalah **langsung** oleh test/smoke yang membangun literal
`AnalysisRecord` dan menulisnya sendiri (bukan lewat `analyzeToken`).

| # | Jalur | Pemanggil | Client / RPC | Origin yang benar | Cara deklarasi |
|---|---|---|---|---|---|
| 1 | CLI produksi | `src/analysis/cli.ts:157` → `analyzeToken` | `buildClient()` asli + RPC live | `'live'` | Deklarasi eksplisit `origin: 'live'` di pemanggilan `analyzeToken` |
| 2 | Route produksi | `src/server/routes.ts:225` `handleAnalyze` → `analyzeToken` | `buildClient()` asli + RPC live | `'live'` | Deklarasi eksplisit lewat `deps.analyzeOrigin` (wajib di `ServerDeps`; `main.ts` meneruskan `'live'`) |
| 3 | Route + seam test | `handleAnalyze` dengan `deps.analyzeClient` / `deps.analyzeConnection` ter-injeksi | Fake CoinGecko + fake RPC | `'fixture'` | Deklarasi eksplisit `analyzeOrigin: 'fixture'` saat konstruksi server test |
| 4 | `analyzeToken` langsung di test | `tests/backend-analyze-e2e.test.ts`, `tests/analyze-*.test.ts` | Fake | `'fixture'` | Deklarasi eksplisit `origin: 'fixture'` di `AnalyzeOptions` |
| 5 | Factory test → `appendAnalysis` langsung | `tests/analysis-history.test.ts:41`, `tests/backend-api.test.ts:54`, `tests/tool-registry.test.ts:110`, `tests/chat-*.test.ts` | — (literal) | `'fixture'` | Literal dasar factory tambah `origin: 'fixture'` |
| 6 | Smoke seeder → JSONL langsung | `/tmp/p03-smoke.cjs`, `/tmp/p05-smoke.cjs` (harness) | — (literal) | `'fixture'` | Literal seeder tambah `origin: 'fixture'` |
| 7 | (Masa depan) P0-4 fixture package | Seeder P0-4 (belum ada) | — | `'fixture'` | Syarat downstream: seeder P0-4 WAJIB menulis `'fixture'` saat sheet itu dikerjakan |

**Semua jalur hasil di dalam `analyzeToken`** (gagal validasi mint, gagal fetch, sukses)
memanggil fungsi `record()` yang sama — origin ditulis di literal record itu **sekali**,
bukan per jalur hasil. Record analisis yang gagal tetap membawa origin yang benar
(gagal live = record live yang gagal; gagal fixture = record fixture yang gagal).

### 4.2 Aturan penentuan origin — deklarasi eksplisit + fail closed (DIREVISI v2)

**Aturan yang berlaku (menggantikan §4.2 draf v1 seluruhnya):**

```ts
// AnalyzeOptions (analyze.ts) — origin WAJIB, tanpa default:
origin: 'live' | 'fixture';

// Di dalam analyzeToken, literal record:
origin: opts.origin,

// ServerDeps (routes.ts) — wajib:
analyzeOrigin: 'live' | 'fixture';

// GuardianServerOptions (api.ts) — wajib:
analyzeOrigin: 'live' | 'fixture';

// main.ts — konstruksi produksi mendeklarasikan eksplisit:
createGuardianServer({ ..., analyzeOrigin: 'live' });
```

Tiga lapis fail-closed (masing-masing menutup satu cara record baru tanpa origin bisa lolos):

1. **Type-level (compile-time).** `AnalyzeOptions.origin`, `ServerDeps.analyzeOrigin`,
   dan `GuardianServerOptions.analyzeOrigin` semuanya wajib. Pemanggil yang lupa
   mendeklarasikan — CLI, route, helper test `startServer`, test langsung — gagal
   compile. Tidak ada `?`, tidak ada `??`, tidak ada default.
2. **Runtime writer.** `appendAnalysis` menerima `NewAnalysisRecord` dan `validateRecord`
   menolak record tanpa origin (atau dengan nilai di luar dua yang diizinkan) dengan
   `INVALID_RECORD` — tidak ada yang tertulis. Ini satu-satunya titik tulis, jadi
   satu penolakan ini menutup **semua** jalur penulisan sekaligus (inilah jawaban atas
   syarat owner "uji seluruh jalur penulisan agar tidak ada record baru tanpa origin":
   funnel-nya yang diuji, bukan tiap jalur satu per satu — lihat §5.2 butir 3).
3. **Runtime route (defense in depth).** `handleAnalyze` memeriksa
   `deps.analyzeOrigin === undefined` sebelum memanggil `analyzeToken` → 500
   `ANALYSIS_FAILED`, tanpa menulis record. Tidak terjangkau di kode bertipe
   (field-nya wajib), tetapi menutup pemanggil JS dan drift masa depan.

**SUPERSEDED — aturan draf v1 yang dicabut dan DILARANG dipakai kembali:**

- (i) Default `opts.origin ?? 'live'` di `analyzeToken`. Dicabut: default implisit
  dilarang koreksi owner butir 4 ("jangan menggunakan default live atau fixture
  secara implisit").
- (ii) Fail-safe `injectionActive → 'fixture'` (menurunkan origin dari keberadaan
  injeksi di `handleAnalyze`). Dicabut: menyimpulkan origin dari kondisi lingkungan
  dilarang koreksi owner butir 1 — sekalipun arahnya "aman". Yang menggantikannya
  adalah deklarasi eksplisit `analyzeOrigin: 'fixture'` oleh test yang menginjeksi.

**Alternatif yang dipertimbangkan dan ditolak (tetap ditolak di v2):**

- *Turunkan origin dari `client instanceof` / tipe transport:* rapuh; kelas client
  bisa dipakai ulang lintas jalur.
- *Turunkan origin dari `GUARDIAN_DEMO_MODE` / mode server:* ditolak eksplisit oleh
  keputusan desain — mode server adalah pernyataan operator tentang deployment,
  bukan properti record; record live yang dibaca saat server demo akan salah label.

**Tidak ada lagi keputusan yang tersisa untuk owner di §4.2:** mekanisme
`ServerDeps.analyzeOrigin` eksplisit sudah diputuskan owner (koreksi butir 1).

---

## 5. Test untuk live, fixture, dan unknown

### 5.1 History — `tests/analysis-history.test.ts` (baru)

1. Append record `origin: 'live'` → baca ulang dari disk → `origin === 'live'` (verbatim).
2. Append record `origin: 'fixture'` → baca ulang dari disk → `origin === 'fixture'`.
3. Append record **tanpa** `origin` → baca ulang → `origin === undefined`
   (jalur record lama tetap utuh; tidak ada default yang disisipkan penulis).
   **Catatan:** test ini memakai tipe `AnalysisRecord` (baca), bukan `NewAnalysisRecord` —
   ia membuktikan reader menerima legacy, bukan membuktikan writer boleh menulis tanpa origin.
4. Append record `origin: 'bogus'` → `INVALID_RECORD`, **tidak ada yang tertulis**.
5. Append record dengan field ekstra tak dikenal → tetap dibuang serializer,
   **tetapi** `origin` TIDAK dibuang (menangkap kegagalan allowlist §3.2).
6. `findAnalysisByRunId` / `findLatestAnalysisByMint` mengembalikan record dengan
   `origin` utuh (bukti read path tidak menanggalkan field baru).
7. **(Baru v2) Append via `NewAnalysisRecord` tanpa origin → `INVALID_RECORD`,
   tidak ada yang tertulis.** Ini test fail-closed penulis: membuktikan tidak ada
   record baru tanpa origin yang bisa lolos lewat funnel mana pun. (Secara type,
   pemanggilan ini sudah gagal compile — test memakai cast untuk mencapai runtime check.)

### 5.2 Analisis end-to-end — `tests/backend-analyze-e2e.test.ts` (baru/diubah)

1. Jalur sukses dengan fake RPC + fake CoinGecko dan `analyzeOrigin: 'fixture'`
   yang dideklarasikan di konstruksi server → record tersimpan membawa
   `origin: 'fixture'`; `GET` re-read mengembalikan `origin: 'fixture'`.
2. Jalur gagal (mint bukan-mint) dengan `analyzeOrigin: 'fixture'` → record kegagalan
   tetap membawa `origin: 'fixture'` + `failureReason` (bukti origin ditulis di
   semua jalur hasil, bukan hanya sukses).
3. **(Baru v2, menggantikan test "default live" draf v1) Fail-closed route:**
   konstruksi server dengan `analyzeOrigin` undefined (via cast) → `POST /api/analyze`
   mengembalikan 500 sebelum `analyzeToken` dipanggil; tidak ada record tertulis.
   (Test "panggilan langsung tanpa origin → `'live'` " draf v1 DIHAPUS — perilaku itu
   dilarang koreksi owner; pemanggilan tanpa origin kini gagal compile.)
4. **(Baru v2) Penegakan compile-time:** `npm run build` + `npm run typecheck`
   adalah bukti bahwa setiap pemanggil `analyzeToken` / `createGuardianServer`
   mendeklarasikan origin — bila satu call site tertinggal, build gagal. Tidak ada
   file test terpisah untuk ini; build itu sendiri buktinya.

### 5.3 Fixture factory — semua file §1 butir 8–12

1. Setiap factory yang diubah: literal dasarnya kini membawa `origin: 'fixture'`;
   test yang memakai factory itu tetap hijau tanpa perubahan lain.
2. Satu test `unknown` per factory yang relevan (atau satu test terpusat di §5.1
   butir 3): factory dengan `origin` dihapus via override → record tanpa origin
   tetap valid dan terbaca sebagai unknown.
3. **(Direvisi v2) Setiap konstruksi server test WAJIB mendeklarasikan
   `analyzeOrigin`.** Helper `startServer` (tests/backend-api.test.ts) dan helper
   sejenis diperbarui untuk menerima/meneruskan `analyzeOrigin`; test yang menginjeksi
   fake client/RPC meneruskan `'fixture'`. Compiler memaksa ini — tidak ada lagi
   checklist manual sebagai satu-satunya pengaman (checklist draf v1 digantikan
   penegakan type + runtime §4.2).

### 5.4 Dashboard smoke — `/tmp/p05-smoke.cjs` (diperluas, 0 chat ask)

Seed tiga record di direktori state sementara (konteks static-file, seperti smoke P0-5 —
tanpa chat ask, tanpa API live):

1. Record `origin: 'live'` → panel menampilkan label live.
2. Record `origin: 'fixture'` **dengan `source: 'coingecko-pro'`** → panel menampilkan
   label fixture (bukti negatif kunci: label TIDAK disimpulkan dari `source`).
3. Record **tanpa** `origin` (legacy) → panel menampilkan `Origin unknown`.
4. Cek regresi: 13 cek P0-5 (label Log + pill Radar + render verbatim) tetap lolos;
   18 cek P0-3 + 11 cek P0-2 tetap lolos bila smoke gabungan dijalankan.

### 5.5 Regression — suite penuh

`npm test` hijau penuh (baseline 715 + test baru). `npm run build` exit 0,
`npm run typecheck` exit 0. Tidak ada test lama yang diubah perilakunya kecuali
literal factory yang ditambah satu field (field aditif; assertion lama yang
membandingkan record utuh — bila ada — diperbarui untuk menyertakan origin).

---

## 6. Dampak terhadap API dan dashboard

### 6.1 API — tidak ada endpoint baru; satu field tambahan yang backward-compatible

- `GET /api/analysis/:runId` mengembalikan record telanjang (`sendJson(res, 200, record)`).
  `origin` mengalir otomatis begitu tertulis; **tidak ada perubahan handler, tidak ada
  route baru, tidak ada field baru di luar record.**
- **Dokumentasi (koreksi owner butir 5):** respons `GET /api/analysis/:runId` mendapat
  field tambahan yang backward-compatible — record baru dapat memuat `origin`
  (`'live'` | `'fixture'`); record legacy mengembalikan respons **tanpa** field `origin`,
  dan klien HARUS memperlakukannya sebagai unknown (bukan menebak). Didokumentasikan
  di adendum (§1 butir 14) dan di komentar handler.
- `POST /api/analyze` mengembalikan `AnalysisResult` (bukan record; hanya `runId`,
  `historyFile`, `historyError`). Tidak ada perubahan — dashboard mengambil record
  lewat `GET` (desain P0-2), bukan dari respons analyze.
- `POST /api/chat` tidak membawa record dan tidak butuh origin (lihat §6.2).
- Tidak ada perubahan rate limit, body cap, CORS, host, atau auth.

### 6.2 Chat dan tools — tidak berubah

- Chat (`explain_analysis_status`, `get_analysis_result`, `lookup_run`) membaca status/
  alasan verbatim dari record tersimpan. Keputusan desain owner menyebut dashboard
  saja; chat tidak menampilkan label sumber dan tidak diubah — **tidak ada perubahan
  perilaku chat maupun tools** (koreksi owner butir 5). Tool `get_analysis_result`
  / `lookup_run` mengembalikan record apa adanya — `origin` ikut serta tanpa perubahan tool.
- Privacy Guard, refusal pre-check, limits: tidak tersentuh.

### 6.3 Dashboard — satu elemen, satu aturan (label legacy DIPUTUSKAN)

**Perubahan:** elemen label baru di `#section-strategies` + satu baris logika di
`renderStrategiesRecord` (app.js). **Aturan render (verbatim, tanpa inferensi):**

```js
// Hanya record.origin yang dibaca. source, endpoint, URL, dan mode server
// TIDAK PERNAH dibaca untuk label ini.
const originLabel =
  record.origin === 'live' ? 'Live'
  : record.origin === 'fixture' ? 'Fixture'
  : 'Origin unknown';
setText('strat-origin', originLabel);
```

- Teks label: `Live` / `Fixture` / `Origin unknown`
  (kata sifat singkat; konsisten dengan gaya label panel yang ada).
- **Label `unknown` DIPUTUSKAN owner (koreksi butir 2): tampilkan `Origin unknown`.**
  Alternatif "sembunyikan label" dari draf v1 DITUTUP — menyembunyikan tidak dapat
  dibedakan dari "label belum diimplementasikan", sehingga penonton tidak bisa tahu
  apakah asal-usul record memang tidak tercatat.
- Semua string lewat `textContent` (seperti sisa panel P0-2); tidak ada `innerHTML`.
- Pill Radar dan label Log P0-5 tidak berubah (ketiga teks pill + aturan label Log
  tetap seperti yang sudah diterima).

---

## 7. Regression test dan acceptance criteria

### 7.1 Baseline Gate (sebelum perubahan apa pun)

Verifikasi repo/branch/HEAD, `npm run build`, `npm run typecheck`, `npm test` —
bandingkan dengan baseline §0 (715/715). Bila berbeda: **STOP dan laporkan**,
jangan ubah file apa pun.

### 7.2 Acceptance criteria (implementasi dinyatakan selesai bila semuanya hijau)

| # | Kriteria | Bukti |
|---|---|---|
| A1 | Record live membawa `origin: 'live'` lewat deklarasi eksplisit (CLI + route produksi; `main.ts` meneruskan `'live'`) | Test §5.1 butir 1 + build/typecheck (penegakan compile-time §5.2 butir 4) |
| A2 | Record fixture (e2e + semua factory + seeder smoke) membawa `origin: 'fixture'` | Test §5.2 butir 1–2, §5.3 butir 1, smoke §5.4 butir 2 |
| A3 | Record lama tanpa origin tetap valid, terbaca, dan tampil sebagai `unknown` (`Origin unknown`) | Test §5.1 butir 3, §5.3 butir 2, smoke §5.4 butir 3 |
| A4 | `origin` di luar `'live'`/`'fixture'` ditolak penulis (tidak ada yang tertulis) | Test §5.1 butir 4 |
| A5 | `origin` tidak dibuang serializer (baca ulang dari disk, bukan dari memori) | Test §5.1 butir 5 |
| A6 | **Fail-closed (direvisi v2):** penulisan tanpa origin ditolak di writer (`INVALID_RECORD`, §5.1 butir 7) dan di route (500, §5.2 butir 3); **tidak ada default implisit** di jalur mana pun; pemanggil yang lupa gagal compile | Test §5.1 butir 7 + §5.2 butir 3–4 + build/typecheck |
| A7 | Dashboard menampilkan label hanya dari `record.origin` (bukti negatif: fixture dengan `source: 'coingecko-pro'` tetap `Fixture`) | Smoke §5.4 butir 2 |
| A8 | Dashboard `unknown` menampilkan `Origin unknown` (diputuskan — bukan label tersembunyi) | Smoke §5.4 butir 3 |
| A9 | Tidak ada regresi: suite penuh hijau (715 + baru), build + typecheck exit 0, cek P0-2/P0-3/P0-5 tetap lolos | Laporan test + smoke |
| A10 | Tidak ada file di luar §1 yang berubah; tidak ada route baru; tidak ada perubahan perilaku chat, Radar pill, label Log, Trade Engine, atau safety gate | `git status` + grep footprint |

### 7.3 Rollback

Revert perubahan uncommitted pada file §1; tidak ada migrasi yang perlu dibatalkan
(field aditif; record lama tidak pernah diubah). Jalankan ulang full suite
(baseline 715 hijau).

### 7.4 Keputusan yang sudah diambil (tidak ada lagi yang terbuka di rencana ini)

1. Mekanisme origin: deklarasi eksplisit `ServerDeps.analyzeOrigin` — **diputuskan owner
   2026-12-04 (koreksi butir 1)**. Turunan dari injeksi ditolak.
2. Label `unknown`: tampilkan `Origin unknown` — **diputuskan owner 2026-12-04
   (koreksi butir 2)**. Sembunyikan label ditutup.
3. Adendum spec v1.4 §3.9: dibuat terpisah bersama revisi ini — **selesai**
   (`guardian-ai-v2-technical-specification-v1-4-addendum-p0-5b-origin-2026-12-04.md`);
   baseline v1.4 tidak diubah.

**STOP setelah rencana ini diserahkan. Menunggu otorisasi implementasi terpisah dari owner.**

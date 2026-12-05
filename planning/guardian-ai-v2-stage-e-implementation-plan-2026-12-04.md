# GUARDIAN AI v2 — STAGE E IMPLEMENTATION PLAN

**Dokumen:** rencana implementasi Stage E (P4 — Demo + Regresi)
**Tanggal:** 2026-12-04
**Status:** RENCANA READ-ONLY — bukan otorisasi implementasi
**Baseline:** Technical Specification v1.4 (`guardian-ai-v2-technical-specification-v1-4-2026-12-03.md`,
SHA-256 `c314f9af008046fa4bbc3080fd8ad7ebfffc3cd770e3c13283d2ab616c3e7efc`),
P0 Implementation Plan v1.1, Stage C Implementation Plan v1.2
**Repo:** `Gorustt/long-tail-rebalancer`, branch `main`, HEAD `08bfeaf18b492db050ddbec630eead942c69b8bf`
**Deadline hackathon:** 16 Desember 2026 06:59 WIB (submit); pemenang 22 Desember 2026

> Cara membaca dokumen ini: setiap klaim tentang kode diverifikasi dengan membaca file aktual di
> working tree pada 2026-12-04 ~09:34–10:00 WIB. Angka test (713/713), build, typecheck, dan smoke
> 13/13 adalah angka yang **dilaporkan** Stage D dan Stage D follow-up — review ini read-only dan
> **tidak menjalankan** build/test/smoke apa pun, jadi angka-angka itu tidak diverifikasi ulang di sini.
> Bila sebuah klaim hanya bisa dibuktikan dengan menjalankan test, dokumen ini mengatakannya secara
> eksplisit. Tidak ada keputusan owner yang dibuat di dokumen ini; semua RO tetap terbuka (§12).

---

## 1. Executive summary dan verdict kesiapan

### 1.1 Ringkasan

Empat komponen Guardian masing-masing sudah bekerja sebagai unit yang diuji (Stage A–D):

| Komponen | Keadaan yang terverifikasi dari kode |
|---|---|
| Token Radar | Snapshot Gate 3 (6 token berperingkat, coverage 61,1%, PROVISIONAL) dirender dashboard; scoring M/L/H pure dan teruji; `state-demo/intelligence.json` berlabel demo |
| Analysis Engine | `analyzeToken` lengkap: validasi mint → 5 dataset CoinGecko → pool table → Radar evidence → momentum → likuiditas 2 lapis → `decideStatus` → Analysis History (`runId`, provenance, 3 field versi) |
| Strategies | `decideStatus` adalah tabel aturan berversi murni (AD-17, AD-18, AD-19, AD-20, AD-21); status + alasan direkam dan tidak pernah dihitung ulang oleh Chat |
| AI Chat + Backend | `POST /api/chat`, `POST /api/analyze`, `GET /api/analysis/:runId` di server `node:http` 127.0.0.1; registry 10 tool read-only (Shape A); Privacy Guard dengan demo mode eksplisit; limit 20/hari + cap 4.000 token; Rules Fallback deterministik |
| Trade Engine | Tidak berubah oleh A–D: siklus agent → policy → breaker → intents → `executeTrade` (dry-run default) → decision log + state; seluruh safety gate utuh |

### 1.2 Verdict

**BELUM SIAP sebagai satu produk terintegrasi — SIAP sebagai empat komponen yang masing-masing bekerja.**

Alur demo end-to-end (spesifikasi §12) **belum dapat dijalankan dari dashboard** hari ini. Bukan karena
komponennya rusak, melainkan karena sambungannya belum ada:

1. **Tidak ada pemicu analisis di UI.** Tombol Actions per token di tabel Radar dinonaktifkan
   ("Token Analysis — next phase"); tidak ada kode di `src/` di luar `src/server/` yang memanggil
   `POST /api/analyze`; AI Chat hanya membaca record yang **sudah tersimpan**, tidak pernah memicu
   analisis baru.
2. **Demo dengan nominal tidak dapat menghasilkan contoh §12.** `jupiterTaker: null` → route tidak
   melewatkan quote opts → nominal + tanpa quote → DATA BELUM CUKUP (AD-20). Tanpa nominal, status
   maksimum adalah TUNGGU (RO-01/RO-02 belum diputuskan). Contoh §12 yang berstatus SKIP **tidak
   dapat dicapai** dalam konfigurasi saat ini — SKIP membutuhkan quote live, dan quote live diblokir
   G-C7 Option C.
3. **Tidak ada data demo yang siap pakai di state live.** `state/` tidak berisi `state.json` dan tidak
   berisi `state/analysis/` — dashboard akan menampilkan "No state yet" dan status chat "—" sampai
   paket data demo disiapkan.
4. **Strategies dan Trade tidak punya tampilan.** Nav keduanya dinonaktifkan ("soon"); tidak ada
   panel status Trade Engine yang terstruktur (decision log dirender sebagai JSONL mentah).

Keempat hal di atas adalah pekerjaan Stage E yang sebenarnya — semuanya kecil, semuanya aditif, dan
semuanya dapat diselesaikan sebelum 16 Desember **tanpa** menyentuh Trade Engine, tanpa live quote,
tanpa key Gemini, dan tanpa mengubah satu pun safety gate. Yang tidak dapat dikerjakan Stage E (dan
tidak boleh dipaksakan): membuat LAYAK DIPANTAU tercapai, mengaktifkan quote live, atau menyambungkan
Gemini live — ketiganya menunggu keputusan owner yang terpisah (§12).

**Rekomendasi scope minimum (§15):** P0 (E-P0-1 s.d. E-P0-5) + E1 (compare, kode + test) +
E2 yang dibatasi pada 8 dari 9 kasus §13.1 yang dapat lolos hari ini + checklist penerimaan E3 yang
dijalankan dan dicatat. Demo yang dihasilkan adalah demo **fixture-first, jujur tentang
keterbatasannya**: status TUNGGU / DATA BELUM CUKUP yang dapat dijelaskan, satu kasus penolakan yang
jelas, dan tidak satu pun transaksi live.

---

## 2. Kondisi repository terkini

### 2.1 Baseline terverifikasi (diperiksa langsung, read-only, 2026-12-04 ~09:34 WIB)

| Item | Nilai |
|---|---|
| HEAD | `08bfeaf18b492db050ddbec630eead942c69b8bf` |
| Branch | `main` |
| Working tree | **75 entri** (18 modified tracked + 57 untracked), 0 staged |
| Spec baseline | v1.4, 1.070 baris, SHA-256 `c314f9af…7efc` |
| P0 plan baseline | v1.1, 806 baris, SHA-256 `9c9d5f5b…854` |
| Stage C plan baseline | v1.2, 1.503 baris, SHA-256 `4b0c3238…eae` (tidak diubah) |
| Full test suite | **713/713 lulus, 0 fail, 0 skip, 17 suites** — *dilaporkan Stage D follow-up, tidak diverifikasi ulang di review ini* |
| Build / typecheck | exit 0 — *dilaporkan, tidak diverifikasi ulang di review ini* |
| Browser smoke | 13/13 — *dilaporkan Stage D follow-up, tidak diverifikasi ulang di review ini* |

Seluruh 75 entri dipertahankan selama review ini. Review ini tidak mengubah satu pun file kecuali
dokumen rencana ini sendiri (lihat §12 STOP condition pada laporan pengiriman).

### 2.2 Keadaan file kunci (yang dibaca langsung)

- **Stage A** — `src/analysis/{types,allowlist,validate,freshness,cache,quota,quota-store,history}.ts` ada;
  `usage()` ada di `src/intelligence/coingecko.ts`. Freshness: momentum 24 jam, price/OHLCV/pool
  5 menit, holder 1 jam (`src/analysis/freshness.ts:28-34`). Quota guard 80%, counter persisten
  `state/quota-counter.json`.
- **Stage B** — `src/analysis/{config,pools,liquidity,momentum,strategies,fetch,radar-evidence,analyze,cli}.ts`
  ada; `config/analysis.json` ada dan isinya sesuai keputusan owner (`deviationMode: "absolute"`,
  `maxQuoteNominalUsdc: "5000000"`, `jupiterTaker: null`, `absoluteLiquidityThresholdUsd: null`,
  `momentum.poolScope: null`, `momentum.minChangePct: null`).
- **Stage C** — `src/analysis/{quote,forbidden-takers,deviation}.ts` ada; `quoteOnly` hanya memakai
  `getOrder` + `validateOrderResponse`, tidak pernah menyimpan/meneruskan unsigned tx, tidak pernah
  memanggil `/execute`.
- **Stage D** — `src/server/{tools,routes,api,main}.ts`, `src/chat/limits.ts` ada; `src/chat/{provider,
  engine,context,cli}.ts` termodifikasi sesuai D2/D3; `src/analysis/history.ts` hanya mendapat dua
  lookup read-only (`findAnalysisByRunId`, `findLatestAnalysisByMint`).
- **Stage D follow-up** — `tests/chat-privacy-guard.test.ts` (142 baris, 6 test) dan
  `tests/backend-analyze-e2e.test.ts` (229 baris, 2 test) ada; `demoMode` eksplisit di
  `context.ts:266`, `engine.ts:112,125`, `routes.ts:74,195`, `api.ts:28,51,61`, `main.ts:26,41,47,54`
  (env `GUARDIAN_DEMO_MODE`, hanya `'1'`/`'true'`); `isDemoStateDir` tidak lagi ada sebagai live code
  (hanya komentar penjelasan); seam `analyzeClient?`/`analyzeConnection?` ada di `ServerDeps`
  (`routes.ts:81-82,248-251,279`) dengan default produksi tidak berubah.
- **Trade Engine** — `src/agent/index.ts`, `src/agent/{policy,context,decision-log,state}.ts`,
  `src/actions/{rebalance,revalidate}.ts`, `src/solana/{jupiter,wallet}.ts` tidak berubah oleh A–D
  (sesuai daftar modified: perubahan di file-file ini berasal dari pekerjaan sebelum Stage A).
  `config/policy.json`: SOL 50 / USDC 30 / JUP 20, drift 5pp, `maxSlippageBps` 50, `minTradeUsd` 1,
  DCA $5/24 jam USDC→SOL, breaker −25%/15 mnt dan −40%/1 jam, smartMoney nonaktif.
- **Dashboard** — `src/dashboard/site/{index.html,app.js,style.css}` ada; `docs/` berisi
  `demo-aichat.png` + `demo-dashboard.png` (untracked).
- **Demo state** — `state-demo/` berisi `README.md`, `decisions.jsonl`, `intelligence.json`,
  `state.json` (state.json membawa `"demo": true`; decisions membawa `"mode": "demo"`).
- **Runtime state (`state/`, git-ignored)** — berisi `chat-limits.json`, `decisions.jsonl` (10 baris,
  siklus mock `--mock` tanggal 2026-12-03, `mode: "demo"`, `priceSource: "mock"`), `history/`
  (Radar history `2026-12-02.jsonl` + `latest-snapshot.json`), `intelligence.json` (salinan snapshot
  Gate 3, `generatedAt` 2026-12-02T13:31:06.691Z). **Tidak ada `state.json` dan tidak ada
  `state/analysis/`** — lihat G-E3.

### 2.3 Perbedaan antara laporan lama dan kondisi aktual (temuan review ini)

| # | Klaim lama | Kondisi aktual (diperiksa langsung) | Dampak |
|---|---|---|---|
| D-1 | P0 plan v1.1 §2.5 "cacat": 9 file test untracked disebut **tidak ada** di disk; `approved-exits.example.json` disebut salah letak | **Tidak dapat direproduksi.** Kesembilan file (`tests/{approval-store,decision-log,exit-approval,intent,jupiter-v2,radar-read,reconcile,revalidate,unknown-lock}.test.ts`) **ada** di disk sebagai untracked (terverifikasi `ls` + `git status`); `config/approved-exits.example.json` ada di path yang benar dan §2.5.3 v1.1 mencantumkannya dengan benar sebagai untracked. Klaim cacat itu kemungkinan merujuk ke v1.0 (yang tidak memiliki §2.5 sama sekali — grep tidak menemukan "2.5" di v1.0) atau salah catat. | Tidak ada tindakan. §2.5 v1.1 akurat untuk 9 file itu; yang sudah usang hanyalah angka totalnya (43 entri pada 3 Des → 75 entri sekarang), bukan isinya. |
| D-2 | Plan v1.2 §1.3a langkah 3 + test P11 mencetak rumus sell tanpa pembagi 10⁶ | **Benar, dan sudah ditangani.** Ini cacat dokumentasi plan, bukan cacat implementasi: kode (`deriveSellInput` / `quote.ts`) memakai rumus benar (pembagi `10⁶ × numerator`; P11 → `"200000000000"`; cross-check Q9 harga efektif 0,495). Catatan koreksi sudah ada di `~/MEMORY.md` ("LONG TAIL — STAGE C CATATAN KOREKSI RUMUS SELL"); plan v1.2 **tidak diubah** (SHA tetap `4b0c3238…eae`) sesuai instruksi owner 2026-12-03 22:57 WIB. | Tidak ada tindakan di Stage E. Jangan "memperbaiki" plan v1.2. |
| D-3 | Full suite 713/713, build/typecheck exit 0, smoke 13/13 (Stage D follow-up) | **Dilaporkan, tidak diverifikasi ulang.** Review ini dilarang menjalankan build/test (tugas read-only), jadi angka-angka itu diterima sebagai baseline yang dilaporkan dan harus direproduksi sekali sebelum implementasi Stage E dimulai (langkah 0 di §8). | Baseline regresi Stage E = 713/713 (angka laporan). |
| D-4 | Alur demo §12 spesifikasi: pengguna bertanya di AI Chat dengan jumlah USDC → mint divalidasi → data dikumpulkan → Engine menilai → quote-only → Strategies menetapkan status → Gemini menjelaskan | **Tidak sesuai dengan kode yang ada.** `POST /api/chat` hanya membaca record yang **sudah tersimpan** (`routes.ts`: runId menang, lalu record terbaru untuk mint, lalu null); tidak ada pemicu analisis dari chat. `POST /api/analyze` tidak punya pemanggil di luar `src/server/`. Quote untuk nominal tidak dapat berjalan karena `jupiterTaker: null` (G-C7). Ini **temuan sentral** rencana ini (G-E1, G-E2), bukan kontradiksi laporan — spesifikasi §12 mendeskripsikan alur yang dimaksud, dan E3 adalah tahap yang mewujudkannya. | E3 harus memutuskan bentuk pemicu analisis (rekomendasi §5: tombol Analyze eksplisit; chat tetap read-only). |
| D-5 | Keputusan owner 2026-12-02: UI resmi 7 tab (Dashboard, AI Chat, Portfolio, Meme Intelligence, Topic Intelligence, Policies, Evidence) | **Tidak tercermin di dashboard saat ini.** Nav berisi AI Chat, Token Radar, Strategies (disabled, "soon"), Trade (disabled, "soon"), Portfolio/Wallet, Decision Log, FAQ. Tidak ada tab Meme Intelligence / Topic Intelligence, dan tidak ada implementasi keduanya di `src/` (0 implementasi Intelligence di luar Radar — sesuai laporan koreksi prioritas 2026-12-02 17:06 WIB). Dashboard dibangun mengikuti layout referensi yang dikunci untuk ranking screen, bukan keputusan 7 tab. Kedua keputusan itu berdampingan tanpa resolusi. | Keputusan owner diperlukan di E3: pertahankan layout saat ini (demo) atau implementasikan 7 tab. Meme/Topic Intelligence **di luar scope Stage E** tugas ini. |
| D-6 | `src/analysis/liquidity.ts:84` masih berisi string "Stage C not implemented" | **Dikonfirmasi dari laporan Stage C** (belum diperiksa ulang baris-per-baris di review ini — string itu berada di luar jalur yang dibaca untuk peta integrasi; dicatat sebagai temuan laporan, bukan temuan verifikasi langsung). Perbaikan satu baris itu belum diotorisasi. | Masuk P2 (G-E11) — butuh otorisasi satu baris yang terpisah. |
| D-7 | Ringkasan konteks menyebut "Stage D follow-up … smoke browser mandiri Muse 13/13" | Konsisten dengan laporan Stage D follow-up; tidak diverifikasi ulang di sini (alasan sama dengan D-3). | — |

---

## 3. Peta integrasi empat komponen

Peta ini menggambarkan sambungan **sebagaimana adanya di kode**, bukan sebagaimana dimaksud spesifikasi.
Tanda `→` berarti "memanggil/membaca"; tanda `✕` berarti "sengaja tidak ada sambungan".

```
                         CoinGecko Pro API (atau helper)
                              │  5 dataset + GET /key
                              ▼
   ┌──────────────┐   buildRadarEvidence()    ┌──────────────────┐
   │  TOKEN RADAR │ ── scoring functions ──▶  │  ANALYSIS ENGINE │
   │  radar.ts /  │   (M/L/H murni,           │  analyze.ts      │
   │  score.ts    │    read-only,              │  fetch → pools → │
   │  snapshot    │    tanpa screening)         │  momentum →      │
   │  Gate 3      │                           │  liquidity →     │
   │  (6 token)   │                           │  decideStatus()  │
   └──────┬───────┘                           └────────┬─────────┘
          │ snapshot JSON (state/intelligence.json    │ AnalysisResult
          │  atau state-demo/intelligence.json)       │ + runId
          ▼                                           ▼
   ┌──────────────┐                           ┌──────────────────┐
   │  DASHBOARD   │                           │  ANALYSIS HISTORY│
   │  app.js      │                           │  state/analysis/ │
   │  (Radar +    │                           │  <YYYY-MM-DD>    │
   │   Holdings + │                           │  .jsonl          │
   │   Log + Chat)│                           └────────┬─────────┘
   └──────┬───────┘                                    │
          │ POST /api/chat {question, mint?, runId?}   │ findAnalysisByRunId /
          │ POST /api/analyze {mint, amountUsdc?,      │ findLatestAnalysisByMint
          │   cluster?}  ✕ TIDAK ADA pemanggil UI      ▼
          │ untuk /api/analyze (G-E1)         ┌──────────────────┐
          ▼                                  │  AI CHAT + BACKEND│
   ┌────────────────────────────────────────▶│  server/routes.ts │
   │                                           │  engine.ts        │
   │                                           │  (refusal dulu,   │
   │                                           │   lalu context,   │
   │                                           │   lalu provider / │
   │                                           │   Rules Fallback) │
   │                                           └────────┬─────────┘
   │                                                    │ reads (read-only)
   │                                                    ▼
   │                                           ┌──────────────────┐
   │                                           │  TRADE ENGINE    │
   │                                           │  (status saja)   │
   │                                           │  state.json,     │
   │                                           │  decisions.jsonl,│
   │                                           │  policy.json     │
   │                                           └──────────────────┘
   │
   │  ✕ AI Chat / Radar TIDAK PERNAH memanggil:
   │    signing, Keypair, /execute, rebalance,
   │    actions/*, agent/index.ts, WALLET_SECRET_KEY
   └────────────────────────────────────────────
```

### 3.1 Radar → Analysis Engine: berbagi fungsi scoring, BUKAN berbagi data

- `analyzeToken` **tidak membaca** snapshot Radar apa pun (`state/intelligence.json`,
  `state-demo/intelligence.json`). Ia mengambil ulang 5 dataset CoinGecko yang sama
  (`fetchAnalysisData`: token, pools, top_holders, holders_chart, OHLCV) dan menjalankan ulang
  fungsi scoring yang sama melalui `src/analysis/radar-evidence.ts` (`buildRadarEvidence`).
- Adapter itu memanggil `scoreMomentum / scoreLiquidity / scoreHolder / computeComposite /
  computeConfidence / computeCoverage / classifyAdvice / lifecycleStage` dari `src/intelligence/score.ts`
  sebagai input read-only, tanpa mengubah `score.ts`/`radar.ts` (penjaga B4; AD-03).
- Perbedaan yang disengaja dari pipeline Radar (`radar-evidence.ts` header): **tanpa screening**
  (Engine menganalisis mint apa pun dan memutuskan via Strategies), **tanpa discovery fallback**
  (nilai hilang = null, bukan fallback), **tanpa ranking** dan tanpa second pass duplikat simbol.
  Identitasnya dibuktikan oleh test: dengan input fixture Gate 3, adapter harus mereproduksi skor
  fixture secara eksak (`tests/radar-evidence.test.ts`).
- **Konsekuensi untuk demo:** ranking Radar dan status Analysis adalah dua pandangan atas fungsi
  scoring yang sama pada **waktu fetch yang berbeda** — bukan satu pipeline. Keduanya bisa berbeda
  (snapshot 2 Des vs analisis hari ini) dan itu sesuai desain (§5.3: jangan pernah memakai snapshot
  Radar sebagai pengganti analisis live). Demo harus menjelaskannya begitu, bukan menyembunyikannya.
- Satu-satunya penghubung data Radar → Engine adalah **mint** (alamat yang sama) dan **fungsi scoring**
  yang sama. Tidak ada `runId` bersama antara snapshot Radar dan Analysis History (lihat G-E9).

### 3.2 Analysis Engine → Strategies: status adalah fungsi murni atas bukti

- `analyzeToken` (`src/analysis/analyze.ts:147`) merakit `StatusEvidence` lalu memanggil
  `decideStatus(ev, config)` (`src/analysis/strategies.ts`). `decideStatus` murni dan deterministik:
  bukti yang sama selalu menghasilkan status dan alasan yang sama.
- Urutan precedence total: **DATA BELUM CUKUP → SKIP → TUNGGU → LAYAK DIPANTAU** (first-match).
  DATA BELUM CUKUP: mint tidak valid; mcap null (AD-01, FDV tidak pernah menggantikan); data kritis
  hilang/stale (G-C4: reference price null/tidak-hingga/≤ 0 = data kritis hilang); nominal + quote
  tidak tersedia (AD-20); konflik data. SKIP: hanya red flag deviasi quote, mode-aware
  (`absolute`: |bps| > 300; `signed`: bps < −300; mode null tidak pernah SKIP). TUNGGU: momentum
  tidak terkonfirmasi; 1–2 pool valid (AD-18, maks TUNGGU); momentum hanya di thin pool; likuiditas
  tidak memadai untuk LAYAK DIPANTAU (AD-21); mode deviasi belum diputuskan (RO-03, C2). LAYAK
  DIPANTAU: data cukup + momentum terkonfirmasi + likuiditas memadai + tanpa red flag — **tidak
  terjangkau** selama RO-01/RO-02 belum diputuskan (ditegakkan lewat `liquidityAdequate`, bukan
  special-case).
- `radarAdvice` (INVESTIGATE / HIGH_RISK / dst.) adalah **bukti saja, bukan pemicu**: AVOID/HIGH_RISK
  saja tidak pernah memaksa SKIP (RO-10 terbuka; `strategies.ts` mencatatnya eksplisit).
- Hasilnya (`AnalysisResult`, §5.1) memuat `runId` (`analysis-<ISO>-<6 hex>`), `mint`, `status`,
  `reasons`, `poolTable`, `momentum`, `liquidity`, `provenance` (endpoint + `fetchedAt` + `timeSource:
  'receipt'` + freshness per sumber), `components`/`composite`/`coveragePct`/`confidencePct`,
  `radarAdvice`, `flags`, `missing`, `historyError`, `historyFile`, dan 3 field versi
  (`scorerVersion: 'tahap2-s8-v0'`, `analysisRuleVersion: 'v1.4'`, `policyVersion: '1.0.0'`).
- Setiap analisis — termasuk yang gagal — dicatat di Analysis History
  (`state/analysis/<YYYY-MM-DD>.jsonl`, retensi 30 hari, prune tiap write; field sensitif ditolak;
  hanya field allowlist yang diserialisasi; `history.ts`).

### 3.3 Strategies → AI Chat: status dibawa verbatim, tidak pernah dihitung ulang

- `buildChatContext` (`src/chat/context.ts`) menerima `AnalysisRecord` yang **sudah tersimpan** dan
  mengubahnya menjadi seksi `analysis` dengan `analysisSection()`: status, alasan, provenance,
  validPoolCount, 3 field versi, metadata quote ("quote-only, no transaction exists"), dan
  `failureReason` bila ada — disalin kata-per-kata, tidak pernah diparafrasekan.
- `answerQuestion` (`src/chat/engine.ts`) menggemakan `status`/`runId` dari record itu di objek
  `ChatAnswer` (`statusOut`/`runIdOut`), apa pun isi teks model. Status yang ditampilkan selalu
  nilai itu, bahkan bila teks model menyimpulkan lain.
- Tool registry (`src/server/tools.ts`): `explain_analysis_status` dan `get_analysis_result` /
  `lookup_run` mengembalikan record tersimpan (status + alasan verbatim); `get_quote_metadata`
  mengembalikan metadata saja + catatan "quote-only; no transaction exists". Tidak ada tool yang
  menghitung ulang status.
- **Celah yang dicatat (bukan bug):** CLI chat (`src/chat/cli.ts`) tidak melewatkan `analysisRecord`
  apa pun — status di CLI selalu null. Hanya route server yang me-resolve record (lihat §3.4).
  Lihat G-E5.

### 3.4 AI Chat → Backend: tiga endpoint, satu registry, satu penolakan

- `POST /api/chat` (`routes.ts:handleChat`): body `{question, mint?, runId?}` ≤ 64 KiB, pertanyaan
  ≤ 2.000 karakter. Resolusi record: `runId` menang (404 bila tidak ada); bila tidak, record terbaru
  untuk `mint`; bila tidak ada, null. `answerQuestion` dipanggil dengan `chatLimits` (limit 20/hari
  ditegakkan di dalam engine, sebelum provider; `limitReached` → HTTP 429 dengan body JSON yang
  sama). Respons 200/429: `{answer, engine, model?, note?, status, runId, limitReached}` — `status`
  dan `runId` adalah nilai record tersimpan (atau null).
- `POST /api/analyze` (`routes.ts:handleAnalyze`): body `{mint, amountUsdc?, cluster?}`; mint harus
  base58 32 byte; `amountUsdc` string desimal > 0; cluster `mainnet-beta`/`devnet`. Rate limit 6/menit
  per proses (sliding window, `AnalyzeRateLimiter`). Tanpa kredensial CoinGecko → 503
  `COINGECKO_UNAVAILABLE`. Config gagal dibaca → 500. Sukses → 200 berisi `AnalysisResult` lengkap.
  **Quote hanya diteruskan bila `config.jupiterTaker !== null`** (`routes.ts:279-288`) — saat ini null,
  jadi tidak ada quote yang pernah dicoba dari route ini (lihat G-E2). Seam test
  (`analyzeClient?`/`analyzeConnection?`) hanya aktif bila di-inject; undefined = perilaku produksi.
- `GET /api/analysis/:runId`: record tersimpan atau 404. `runId` divalidasi (tanpa `/`, tanpa `..`).
- Static: `GET /`, `/app.js`, `/style.css` dari `src/dashboard/site/` saja (traversal-protected);
  tanpa CORS; tanpa proxy generik; host tetap `127.0.0.1` (port env, default 3100); tidak ada kunci
  di respons mana pun.
- **Registry (Shape A, 10 tool, allowlist tertutup):** `get_radar_token`, `list_radar_top`,
  `compare_tokens`, `explain_analysis_status`, `get_analysis_result`, `get_quote_metadata`,
  `get_strategies_policy`, `get_portfolio_trade_status`, `explain_rejection`, `lookup_run`.
  `callTool` menolak nama tak dikenal dengan `UNKNOWN_TOOL`. **Disiplin impor terverifikasi dari
  kode:** `tools.ts` hanya mengimpor `fs`, `path`, `bs58`, `../analysis/history` (fungsi baca),
  `../intelligence/snapshot` (`validateSnapshot`), type-only `../intelligence/types`,
  `../agent/state` (`loadAgentState`), `../agent/decision-log` (`DecisionLog.readAll`),
  `../agent/policy` (`loadPolicy`), `../analysis/config` (`loadAnalysisConfig`). Ia **tidak**
  mengimpor `analyze.ts`, `quote.ts`, `strategies.ts`, `solana/jupiter.ts`, `actions/*`,
  `agent/index.ts`, `Keypair`, atau `loadKeypairFromEnv` — tidak ada jalur transitif ke
  signing/eksekusi. Guard test menegaskan hal yang sama pada source dan pada `require.cache`
  (dilaporkan Stage D; tidak dijalankan ulang di review ini).
- **Penolakan sebelum segalanya:** `isActionRequest` (`engine.ts:50`) — pertanyaan yang diawali kata
  tanya (`did/have/what/why/how/...`) bukan instruksi; bentuk imperatif (`buy/sell/swap/trade/
  execute/approve/sign/send/...`), target aksi (`approve/execute/... the exit/trade/...`), atau
  frasa (`do it`, `place the order`) adalah instruksi → `ACTION_REFUSAL` dikembalikan **sebelum**
  context dibangun dan sebelum provider dipanggil. Chat hanya bisa menjelaskan approval apa yang
  masih dibutuhkan; ia tidak pernah mengotorisasi apa pun.

### 3.5 Trade Engine → Dashboard + AI Chat: status saja, read-only, lewat tiga file

- Yang dibaca Chat dan registry hanyalah tiga modul read-only yang diizinkan guard A5:
  `src/agent/state` (`loadAgentState` → `state.json`), `src/agent/decision-log`
  (`DecisionLog.readAll` → `decisions.jsonl`), `src/agent/policy` (`loadPolicy` →
  `config/policy.json`). Guard test (`tests/read-only-guard.test.ts`) melarang impor `src/agent/*`
  lainnya dari `src/chat/` dan `src/server/tools.ts`.
- Isi yang sampai ke Chat: portfolio (holdings + total + drift + breaker trips), strategy/policy
  (target, drift threshold, DCA, breaker, limit, smart-money), last decision (kind, execution, mode,
  reason, trades, recommendedExit, approvalId, dcaHalted), trade engine (execution/mode/router,
  hitungan tx confirmed/failed/unknown, `pendingUnknownTx`, last CONFIRMED tx saja), Radar (top-5
  snapshot), dan seksi Analysis (verbatim, §3.3).
- **Aturan "sent" ≠ "succeeded" ditegakkan di semua lapisan:** `decision-log.ts` membedakan
  `txSignatures` (terkirim) vs `txConfirmed` (terverifikasi) vs `txOutcomes` (confirmed/failed/
  unknown); `context.ts`/`rules.ts`/`tools.ts` hanya menghitung CONFIRMED sebagai sukses; UNKNOWN
  tidak pernah disajikan sebagai sukses.
- Dashboard membaca file yang sama langsung lewat `fetch`: `../state/state.json` (holdings + breaker),
  `../state/decisions.jsonl` (10 baris terakhir, mentah), `../state/intelligence.json` (primer) dengan
  fallback ke `../state-demo/intelligence.json` **hanya bila primer absen** (404/tidak terjangkau);
  primer yang malformed **tidak pernah** di-fallback (fail-closed: jangan pernah mengganti data
  produksi yang korup dengan data demo).
- **Trade Engine sendiri tidak tersambung ke komponen lain.** `src/agent/index.ts` (satu siklus per
  invocasi): policy + state → live context (keypair atau public address read-only; tanpa keduanya
  dan tanpa `--mock` → menolak jalan) → harga CoinGecko Demo (gagal → siklus gagal, tidak pernah
  memakai harga mock) → saldo nyata dari RPC (error RPC → siklus gagal, tidak pernah saldo nol palsu)
  → breaker → keputusan rebalance/DCA → intents dipersist **dulu** → `executeTrade` → konfirmasi
  (live saja) → log + state + Telegram. Mode dry-run adalah default; mode live membutuhkan keypair
  + `EXECUTION_MODE=live` + `LIVE_MAINNET=1` (clusterGuard memblokir mainnet tanpa itu) dan tetap
  melewati revalidasi, UNKNOWN lock, slippage/size. Tidak ada satu pun jalur dari Radar/Chat/
  Analysis ke `executeTrade`, `executeOrder`, atau `loadKeypairFromEnv`.

### 3.6 Batas yang tidak boleh dilintasi Stage E (ditegakkan kode, bukan janji)

| Batas | Penegak di kode |
|---|---|
| Chat tidak mengeksekusi | `isActionRequest` + `ACTION_REFUSAL` sebelum context/provider (`engine.ts:118-121`); provider hanya terima teks, kembalikan teks (`provider.ts`) |
| Radar tidak mengeksekusi | `radar.ts`/`score.ts` murni (tanpa I/O eksekusi); dashboard Radar read-only (fetch snapshot saja) |
| Analysis tidak mengeksekusi | `analyzeToken` tidak mengimpor `jupiter.ts` `executeOrder`, `actions/*`, atau wallet; `quote.ts` hanya memakai `getOrder` + `validateOrderResponse`; unsigned tx tidak pernah disimpan (`history.ts` menolak key sensitif) |
| Quote terpisah dari eksekusi | Validasi `validateOrderResponse` (12 safeguard D-P0-1: `excludeRouters=jupiterz`, `maxSupportedTransactionVersion=0`, `signatureFeePayer === taker`, `gasless === false`, router ∈ {metis, dflow, okx}, tepat satu signer = taker, `transactionVersion == 0`, expiry via blockheight); taker quote-only adalah alamat publik yang private key-nya tidak dipegang Guardian (carve-out §11 spesifikasi) |
| Trade Engine satu-satunya eksekutor | Hanya `agent/index.ts` → `executeTrade` → (live saja) `executeOrder`; `clusterGuard()` memblokir mainnet tanpa `LIVE_MAINNET=1`; mode read-only (`WALLET_PUBLIC_KEY` tanpa signer) **memaksa** dry-run (`effectiveExecutionMode`) |
| Approval tidak dapat dilewati | Breaker trip hanya menghasilkan `recommendedExit`; exit trade hanya dibuat bila ada `EXIT_APPROVED` yang cocok dan belum kedaluwarsa (`matchApprovedExit`); file `config/approved-exits.json` **tidak ada** (hanya `.example.json`) → fail-closed; approval yang dipakai di-lock dan tidak pernah dipakai ulang (D-P0-3); UNKNOWN lock (`findBlockingUnknown`) memblokir pair yang sama walau ada approval baru |
| "Sent" ≠ "confirmed" | `txOutcomes` + `lastTxSignature` hanya dari CONFIRMED; DCA clock tidak maju pada `unknown`/`expired-unresolved`/`quote-failed`; `pendingUnknownTx` dihitung ulang dari intents tiap save |

---

## 4. Daftar gap aktual

Hanya gap yang ditemukan di kode yang dicantumkan. Tidak ada gap yang dibuat untuk memperluas pekerjaan.
Klasifikasi: **demo-blocker** (alur demo §12 tidak dapat dijalankan tanpanya), **penting** (kejelasan/
konsistensi/kualitas demo), **polish** (opsional bila waktu memungkinkan).

### 4.1 Demo-blocker

| ID | Gap (bukti di kode) | Dampak demo |
|---|---|---|
| G-E1 | **Tidak ada pemicu analisis di UI.** Tombol Actions per token di `app.js` dinonaktifkan (`disabled`, title "Token Analysis — next phase"); grep membuktikan tidak ada pemanggil `POST /api/analyze` di luar `src/server/`; `POST /api/chat` hanya me-resolve record tersimpan (`routes.ts:handleChat`), tidak pernah memicu analisis. | Langkah 2–3 alur demo §12 (pilih token → jalankan analisis) tidak dapat dilakukan dari dashboard. Satu-satunya jalur analisis hari ini adalah CLI (`node dist/src/analysis/cli.js analyze <mint>`) atau HTTP mentah (curl). |
| G-E2 | **Demo dengan nominal tidak dapat menghasilkan contoh §12.** `config.jupiterTaker: null` → `handleAnalyze` tidak melewatkan quote opts (`routes.ts:279-288`) → `amountUsdc` terisi + quote tidak tersedia → `quoteUnavailableWithAmount = true` → DATA BELUM CUKUP (AD-20, `analyze.ts`). Tanpa nominal, status maksimum TUNGGU (momentum tidak terkonfirmasi RO-02 + likuiditas tidak memadai RO-01). Contoh §12 yang berstatus SKIP membutuhkan quote live — diblokir G-C7 Option C. | Demo yang mengikuti §12 kata-per-kata ("tanyakan apakah token layak dipantau dengan jumlah USDC tertentu") akan selalu berakhir DATA BELUM CUKUP bila memakai nominal, atau TUNGGU bila tanpa nominal. SKIP tidak terjangkau; LAYAK DIPANTAU tidak terjangkau. Narasi demo harus jujur tentang ini (lihat §9). |
| G-E3 | **Tidak ada data demo yang siap pakai di state live.** `state/` tidak berisi `state.json` (dashboard Holdings → "No state yet — the agent has not run") dan tidak berisi `state/analysis/` (tidak ada record analisis → status chat "—", `GET /api/analysis/:runId` 404). `POST /api/analyze` tanpa kredensial CoinGecko → 503 `COINGECKO_UNAVAILABLE` (`buildClient()` gagal). Seam fake-client hanya ada sebagai injeksi test (`ServerDeps.analyzeClient?`), bukan mode demo server — tidak ada env/flag yang mengaktifkannya di produksi. | Demo pertama yang dijalankan dari fresh clone gagal di langkah analisis kecuali (a) paket data demo disiapkan dulu (E-P0-4), atau (b) server dijalankan dengan state demo yang disalin + mode demo (lihat §9). |
| G-E4 | **Strategies dan Trade tidak punya tampilan.** Nav keduanya `nav-disabled` ("soon", `index.html:23-24`); tidak ada section Strategies, tidak ada section Trade, tidak ada panel status Trade Engine yang terstruktur — decision log dirender sebagai JSONL mentah 10 baris terakhir (`app.js`). | Langkah 4–7 alur demo (Strategies menampilkan status/alasan/keputusan; pengguna melihat hubungan keputusan dengan portfolio + Trade Engine) tidak punya permukaan. Satu-satunya penjelasan status hari ini adalah teks Chat. |

### 4.2 Penting

| ID | Gap (bukti di kode) | Dampak demo |
|---|---|---|
| G-E5 | **Status tidak konsisten antar permukaan.** (a) CLI chat (`src/chat/cli.ts`) tidak melewatkan `analysisRecord` → status selalu null. (b) Bila mint tidak punya record, `POST /api/chat` menjawab dengan `status: null` ("—" di dashboard) tanpa penjelasan — pengguna tidak dapat membedakan "belum pernah dianalisis" dari "analisis gagal". (c) Dashboard chat menurunkan mint dari teks pertanyaan (verbatim base58 atau satu kecocokan simbol/nama yang tidak ambigu); bila ambigu → tidak ada mint yang dikirim → status "—" tanpa penjelasan. | Judge dapat mengira "—" berarti sistem rusak, padahal artinya "belum ada record". |
| G-E6 | **E1 compare belum diimplementasikan.** Tidak ada `src/analysis/compare.ts` (daftar `src/analysis/` tidak memuatnya). `compare_tokens` di registry hanya membandingkan dua token **dari snapshot Radar** (field-per-field, tidak pernah menyatakan pemenang) — bukan dua analisis segar dengan window/amount/aturan yang sama sesuai §9/AD-13. | §9 dan AD-13 (bagian dari P4) belum ada. Demo tidak dapat menunjukkan perbandingan dua token. |
| G-E7 | **E2 regression baseline belum diimplementasikan.** Tidak ada `tests/analysis-baseline/` dan tidak ada `tests/analysis-baseline.test.ts`. 9 kasus §13.1 belum punya dataset; kasus 6 (LAYAK DIPANTAU) tidak dapat lolos sampai RO-01 diputuskan. | Tidak ada bukti regresi formal bahwa keempat status + precedence AD-17 benar. Ini adalah RO-11 itu sendiri (dataset = deliverable). |
| G-E8 | **Status Trade Engine tidak tersaji sebagai panel terstruktur.** Data-nya ada di context Chat (`tradeEngine` section) dan di tool `get_portfolio_trade_status`, tetapi: (a) tidak ada route HTTP yang mengekspos registry — `callTool` hanya dipakai test; (b) dashboard tidak punya panel "Trade Engine" — hanya Holdings, Breaker (list), dan Log mentah. | Langkah 6–7 alur demo bergantung sepenuhnya pada teks Chat. Judge yang tidak bertanya tidak melihat status engine, gates, atau `pendingUnknownTx`. |
| G-E9 | **Traceability runId parsial.** Rantai mint → record analisis (`runId`) → status chat (runId yang sama) → `GET /api/analysis/:runId` **lengkap**. Tetapi: (a) snapshot Radar tidak membawa `runId` apa pun (hanya `generatedAt` + `stats`); dashboard tidak dapat menunjukkan "ranking ini berasal dari run X" — tautannya hanya mint + timestamp, dan history Radar (`state/history/2026-12-02.jsonl`, runId `radar-2026-12-02T13:31:06.691Z-0956e7`) tidak dibaca dashboard. (b) Decision log memakai `cycleId` (`p0-<ISO>-<hex>`), namespace ID yang berbeda dari `runId` analisis (`analysis-<ISO>-<hex>`); tidak ada tautan runId ↔ cycleId. | Demo dapat menelusuri satu token dan satu runId antar komponen Analysis/Chat, tetapi tidak dapat menelusuri ranking Radar ke satu run analisis, dan tidak dapat menautkan satu keputusan Trade Engine ke satu runId analisis. |
| G-E10 | **Pemisahan demo vs live belum lengkap.** Yang sudah benar: `GUARDIAN_DEMO_MODE` eksplisit, default off, tidak pernah dari nama path (Stage D follow-up); `--mock` agent hermetic (state in-memory, tidak pernah menyentuh `state/state.json`); fallback Radar primer → `state-demo` hanya bila primer absen dan tidak pernah untuk primer yang malformed. Yang belum: (a) fallback Radar otomatis — pill berubah teks ("ILLUSTRATIVE SNAPSHOT" vs "SNAPSHOT"), tetapi tidak ada penanda eksplisit lain bahwa data yang tampil adalah fixture; (b) `state/decisions.jsonl` saat ini berisi 10 siklus **mock** (`mode: "demo"`, `priceSource: "mock"`) yang dirender dashboard tanpa label "mock" di luar isi JSON-nya; (c) server tidak punya mode demo untuk `/api/analyze` — seam fake hanya untuk test, tidak terhubung ke env/flag apa pun. | Risiko demo: penonton mengira data mock sebagai data live bila narator tidak menjelaskannya. |
| G-E11 | **Temuan ranking F-A2–F-A8 masih terbuka; string usang `liquidity.ts:84`.** Terverifikasi dari kode: tabel tidak punya kolom Advice/Lifecycle (F-A2); Score Filter default "Composite" (F-A3); "AI Confidence Avg" bersarang di kartu High-Risk (F-A4); id + wrapper `.shell` di luar 2 pengecualian D-AC10 (F-A6). F-A5 (sidebar 294 vs ~358px) dan F-A7/F-A8/F-A10 adalah klaim audit yang dilaporkan, tidak diukur ulang di review ini. String `liquidity.ts:84` ("Stage C not implemented") adalah temuan laporan Stage C yang belum diperbaiki (butuh otorisasi satu baris). OD1–OD3 masih "—" (keputusan owner belum ada). | Kualitas tampilan ranking, bukan fungsi demo. F-A2–F-A6 menunggu jawaban owner (lembar keputusan sudah disiapkan terpisah); implementasinya bukan bagian P0. |
| G-E12 | **Defek provenance F-11 pada fixture masih tampil sebagai evidence.** `state-demo/README.md` mendokumentasikannya: 6 string evidence candle mengutip `/pools` padahal nilainya dari `/ohlcv`, dan `holder_trend_7d` terduplikasi (2 string identik per token, 12 total). Fix kode ada di working tree (`radar.ts`/`score.ts`, belum di-commit); fixture sengaja tidak ditulis ulang. Kolom "Catalyst / Evidence Rationale" dashboard menampilkan maksimal 2 string evidence pertama per token — termasuk string yang cacat itu. | Demo menampilkan evidence yang diketahui cacat provenancenya tanpa pengungkapan di dashboard (pengungkapan hanya ada di README). |
| G-E13 | **P-5 risk score belum diimplementasikan (Stage 2).** FAQ dashboard mengatakannya dengan jujur ("Full P-5 is Stage 2 (not enforced yet)"). Bukan blocker demo; dicatat agar tidak ada yang mengklaimnya ada. | — |
| G-E14 | **Ketergantungan layout deployment (RO-09).** Dashboard mengambil `../state/state.json`, `../state/decisions.jsonl`, `../state/intelligence.json` lewat path relatif — hanya benar bila dashboard disajikan dari `src/dashboard/site/` dengan `state/` sebagai sibling (layout Pages Option A). Bila disajikan dengan layout lain, Holdings/Log/Radar menampilkan "No state yet" / "No decisions yet" / "NO RADAR DATA". | Demo lokal (server `node:http` dari root repo) benar; deployment Pages menunggu RO-09 + otorisasi terpisah. |
| G-E15 | **Limit demo yang perlu dinarasikan, bukan diperbaiki.** Rate limit `/api/analyze` 6/menit per proses (in-memory) — demo live yang menembak analisis berkali-kali akan kena 429; limit chat 20/hari per file counter (single-user by design, RO-07 terbuka); CoinGecko Analyst key **berakhir 31 Des 2026** (risiko jadwal operasional, sudah dicatat di P0 plan §11.1). | Storyboard harus mengatur tempo (atau memakai record yang sudah direkam). |

### 4.3 Polish (opsional)

| ID | Item |
|---|---|
| G-P1 | F-A5 (sidebar 294 → ~358px, CSS-only) — hanya bila owner memilih 358. |
| G-P2 | F-A7 (evidence terpotong — teks lengkap hanya di hover; sudah ada `title=` di `app.js`, tetapi sel tetap padat), F-A8 (overflow horizontal di 1600×1000), F-A10 (console.warn untuk parse failure). |
| G-P3 | String usang `liquidity.ts:84` (lihat G-E11) — satu baris, butuh otorisasi terpisah. |
| G-P4 | Tab Meme Intelligence / Topic Intelligence — **di luar scope Stage E tugas ini** (0 implementasi di `src/`; keputusan produk 2026-12-02). Dicatat di sini hanya agar tidak ada yang mengira Stage E meliputinya. |
| G-P5 | Ikon Guardian masih placeholder (SVG "G" di `index.html`) — keputusan desain owner yang belum ada. |

---

## 5. Prioritas implementasi (P0 / P1 / P2)

**Aturan:** P0 = hanya yang benar-benar dibutuhkan agar alur demo end-to-end berfungsi. P1 = penting
untuk kejelasan, konsistensi, dan kualitas demo. P2 = polish opsional bila waktu memungkinkan.
Setiap item memakai format: tujuan, masalah, file, dependensi, risiko, test + acceptance, keputusan
owner tambahan.

### 5.1 P0 — wajib untuk demo end-to-end

#### E-P0-1 — Pemicu analisis dari dashboard (Radar → Analyze)

- **Tujuan:** pengguna memilih satu token di tabel Radar (atau menempelkan mint) dan menjalankan
  analisis dari dashboard; hasilnya (status, alasan, runId, provenance) tampil di panel Analysis.
- **Masalah yang diselesaikan:** G-E1. Hari ini satu-satunya jalur analisis adalah CLI/curl.
- **File yang diperkirakan terlibat:** `src/dashboard/site/app.js` (aktifkan tombol Actions per baris +
  input mint + `POST /api/analyze` + render hasil), `src/dashboard/site/index.html` (section/panel
  Analysis + input mint + elemen status/runId/provenance), `tests/backend-api.test.ts` (perluasan:
  respons analyze untuk mint dari UI), smoke browser (alur klik → panel tampil).
- **Dependensi:** D1 (route sudah ada), B4 (`analyzeToken` sudah ada). Tidak bergantung pada E1/E2.
- **Risiko:** sedang (dashboard). Perubahan UI dapat merusak tampilan Radar yang sudah ada — mitigasi:
  perubahan aditif (tombol + panel baru, tabel tidak diubah); smoke test sebelum/sesudah.
- **Test + acceptance:** (a) klik Analyze pada SI (fixture) → panel menampilkan status + alasan +
  runId yang sama dengan respons HTTP; (b) tanpa kredensial CoinGecko → panel menampilkan keadaan
  503 yang jujur ("no CoinGecko credentials — demo runs on the recorded fixture"), bukan error
  generik; (c) mint tidak valid → 400 ditampilkan sebagai pesan validasi, bukan crash; (d) smoke
  browser 13/13 tetap hijau + 1 skenario baru (klik Analyze end-to-end).
- **Keputusan owner tambahan:** tidak untuk pemicunya sendiri (E3 sudah menamai `app.js`/`index.html`
  sebagai file E3). **Ya** untuk pilihan data demo-nya (E-P0-4): analisis live butuh otorisasi
  terpisah untuk run + key.

#### E-P0-2 — Panel Strategies minimal (render record tersimpan)

- **Tujuan:** satu panel yang merender satu AnalysisRecord tersimpan: status (verbatim), alasan
  (verbatim, per baris), `validPoolCount`, provenance (endpoint + fetchedAt + freshness), metadata
  quote atau "no quote taken", `failureReason` bila ada, dan 3 field versi — plus baris eksplisit
  "LAYAK DIPANTAU unreachable: RO-01 threshold not set; RO-02 standard not decided" selama kedua RO
  itu terbuka.
- **Masalah yang diselesaikan:** G-E4 (sebagian), G-E8 (sebagian). Hari ini status hanya ada sebagai
  teks Chat dan JSON mentah.
- **File yang diperkirakan terlibat:** `src/dashboard/site/app.js`, `src/dashboard/site/index.html`
  (panel baru; data dari respons `/api/analyze` atau `GET /api/analysis/:runId` — tidak ada route
  baru).
- **Dependensi:** D1 (GET sudah ada), E-P0-1 (panel ini adalah target render-nya).
- **Risiko:** rendah. Render-only; tidak ada logika status baru (status tidak pernah dihitung ulang
  di browser — hanya ditampilkan).
- **Test + acceptance:** (a) record TUNGGU (fixture e2e) dirender dengan status + alasan yang
  identik string dengan record (`GET /api/analysis/:runId` sebagai pembanding); (b) record dengan
  `quote: undefined` menampilkan "no quote taken", bukan "—" yang ambigu; (c) record DATA BELUM
  CUKUP menampilkan `failureReason`; (d) baris RO-01/RO-02 muncul selama null di config.
- **Keputusan owner tambahan:** tidak.

#### E-P0-3 — Penanda "belum pernah dianalisis" di Chat

- **Tujuan:** bila `POST /api/chat` tidak menemukan record untuk mint yang diminta, respons membawa
  penanda eksplisit (mis. `recordFound: false` + `note: "no analysis record for this mint yet — run
  an analysis first"`) dan dashboard menampilkannya, bukan "—" yang diam.
- **Masalah yang diselesaikan:** G-E5(b). Hari ini "—" tidak dapat dibedakan dari kegagalan.
- **File yang diperkirakan terlibat:** `src/server/routes.ts` (field tambahan pada respons chat —
  aditif, bentuk lama tetap), `src/dashboard/site/app.js` (tampilkan note), `tests/backend-api.test.ts`.
- **Dependensi:** D1. Tidak bergantung pada E-P0-1.
- **Risiko:** rendah. Perubahan respons aditif; client lama mengabaikan field baru.
- **Test + acceptance:** (a) chat dengan mint tanpa record → `recordFound: false` + note; (b) chat
  dengan mint ber-record → `recordFound: true`, status verbatim seperti sebelumnya; (c) chat tanpa
  mint → perilaku lama (record null, tanpa note yang menyesatkan).
- **Keputusan owner tambahan:** tidak (kejujuran tampilan).

#### E-P0-4 — Paket data demo (persiapan, bukan kode)

- **Tujuan:** sediakan bukti terekam yang akan dipakai demo, sebelum demo dijalankan: (a) jalankan
  analisis CLI sekali dengan Analyst key untuk token demo (SI + satu token kedua sebagai pembanding
  narasi) sehingga `state/analysis/<tanggal>.jsonl` berisi record nyata; (b) siapkan salinan
  `state-demo/` yang bersih sebagai direktori state demo; (c) catat `runId` yang dihasilkan sebagai
  runId demo.
- **Masalah yang diselesaikan:** G-E3. Tanpa ini, demo dari fresh clone menampilkan "No state yet"
  dan status "—".
- **File yang diperkirakan terlibat:** tidak ada file kode. Output: `state/analysis/*.jsonl` (runtime,
  git-ignored), catatan runId demo di dokumen demo (bukan di repo publik bila mengandung data
  sensitif — record analisis tidak mengandung data sensitif).
- **Dependensi:** A1 (key Analyst — sudah ada, berakhir 31 Des 2026), B4 (CLI sudah ada), otorisasi
  owner untuk satu live run (observasi P0-3 / C1 — **belum ada**).
- **Risiko:** rendah (tidak ada perubahan kode). Risiko proses: run live memakai kuota (±6 calls per
  analisis incl. `/key` — dapat diabaikan terhadap 500rb/bulan); key berakhir 31 Des 2026.
- **Test + acceptance:** (a) `GET /api/analysis/<runId demo>` mengembalikan 200 dengan status +
  alasan yang sama dengan output CLI; (b) dashboard dengan `GUARDIAN_STATE_DIR=<salinan demo>`
  menampilkan record itu; (c) tidak ada kunci di file mana pun yang dihasilkan.
- **Keputusan owner tambahan:** **YA — wajib.** Satu live run + penggunaan key Analyst memerlukan
  otorisasi eksplisit terpisah (P0-3/C1). Tanpa otorisasi ini, demo memakai jalur fixture saja
  (E-P0-4 alternatif di bawah) dan E-P0-1/E-P0-2 tetap berfungsi di atas record fixture.

  **Alternatif tanpa live run (bila otorisasi tidak datang):** demo memakai record yang dihasilkan
  test e2e offline (fake CoinGecko + fake RPC) — tetapi record itu harus diberi label eksplisit
  sebagai **fixture/synthetic** di mana pun ia tampil, dan narasi demo tidak boleh menyebutnya
  hasil live. Alternatif ini tidak membutuhkan otorisasi baru (seam test sudah ada), tetapi
  nilainya sebagai bukti demo lebih rendah.

#### E-P0-5 — Pelabelan demo vs live di semua permukaan

- **Tujuan:** setiap permukaan memberi tahu penonton apakah yang dilihatnya demo/fixture atau live:
  (a) section Decision Log menampilkan label "demo data (mock)" bila entri bermode `demo` /
  `priceSource: "mock"`; (b) panel Analysis menampilkan label sumber record (live vs fixture);
  (c) pill Radar sudah benar — dipertahankan, tidak diubah.
- **Masalah yang diselesaikan:** G-E10(a)(b). Hari ini decision log mock dirender tanpa label.
- **File yang diperkirakan terlibat:** `src/dashboard/site/app.js`, `src/dashboard/site/index.html`.
- **Dependensi:** D3. Tidak bergantung pada E-P0-1.
- **Risiko:** rendah (teks saja).
- **Test + acceptance:** (a) dengan state demo, section Log menampilkan label demo; (b) dengan state
  live (bila ada), label tidak muncul; (c) pill Radar tidak berubah perilakunya (snapshot → "SNAPSHOT
  — NOT LIVE FEED"; fixture → "ILLUSTRATIVE SNAPSHOT — NOT LIVE FEED"; tidak ada data → "NO RADAR DATA").
- **Keputusan owner tambahan:** tidak.

### 5.2 P1 — penting untuk kejelasan, konsistensi, dan kualitas demo

#### E-P1-1 — E1: perbandingan dua token (AD-13, §9)

- **Tujuan:** `compare(mintA, mintB, amountUsdc?)` — kedua token dianalisis dengan window waktu yang
  sama, timestamp fetch yang tercatat, jumlah USDC dan asumsi quote yang sama, aturan scoring dan
  status yang sama; hasil menunjukkan perbedaan likuiditas, volume, momentum lintas pool, risiko,
  quote + price impact, status masing-masing, dan bukti kunci yang membedakan; bila tidak ada yang
  lolos, jawaban yang valid adalah "Belum ada satu pun yang layak dipantau" — jangan pernah memaksa
  pemenang.
- **Masalah yang diselesaikan:** G-E6. §9/AD-13 adalah bagian P4 yang belum ada.
- **File yang diperkirakan terlibat:** baru `src/analysis/compare.ts`, `tests/compare.test.ts`;
  pakai `src/analysis/analyze.ts` dua kali (tidak diubah). UI: CLI dulu (`compare` command);
  route `POST /api/compare` + tombol UI adalah **P2** (lihat E-P2-2), bukan bagian P1 ini.
- **Dependensi:** B4 + C2 (selesai). Tidak menunggu D1–D3 (G-9: E1 paralel dengan D).
- **Risiko:** rendah. Fungsi baru; memakai pipeline yang sudah diuji.
- **Test + acceptance:** (a) kedua token memakai window/amount yang sama (dibuktikan timestamp +
  parameter); (b) tidak ada pemenang yang dipaksa (kedua token tidak lolos → jawaban "Belum ada
  satu pun yang layak dipantau"); (c) perbedaan bukti ditampilkan; (d) suite 713 (baseline laporan)
  tetap hijau + test baru.
- **Keputusan owner tambahan:** tidak untuk implementasinya (E1 sudah didefinisikan di P0 plan §4;
  otorisasi tahap tetap diperlukan per §12 plan — ini bukan otorisasi itu).

#### E-P1-2 — E2: regression baseline, dibatasi pada kasus yang dapat lolos hari ini (AD-26, §13.1, RO-11)

- **Tujuan:** produksi dataset + expected outcome untuk §13.1. Cakupan P1 ini: kasus 1–5 dan 7–9
  (8 kasus). Kasus 6 (LAYAK DIPANTAU) **dicatat sebagai tidak dapat lolos** sampai RO-01 diputuskan
  — test menegaskan LAYAK DIPANTAU **tidak tercapai** (bukan test yang di-skip diam-diam).
- **Masalah yang diselesaikan:** G-E7. Tanpa baseline, kebenaran status + precedence AD-17 hanya
  dibuktikan oleh test unit per komponen, bukan oleh dataset end-to-end.
- **File yang diperkirakan terlibat:** baru `tests/analysis-baseline/` (dataset fixture + expected
  outcome), `tests/analysis-baseline.test.ts`; tidak ada file runtime yang disentuh. Sumber dataset:
  fixture Gate 3 (6 token nyata, coverage 61,1%) + kasus sintetis untuk kondisi yang tidak ada di
  fixture.
- **Dependensi:** B3, C2, E1 (E-P1-1). RO-11 — dataset ini **adalah** deliverable RO-11.
- **Risiko:** tidak ada risiko regresi runtime (hanya test + data). Risiko proses: dataset yang
  tidak mewakili kondisi nyata — mitigasi: pakai fixture nyata + sintetis yang didokumentasikan
  sumbernya.
- **Test + acceptance:** (a) 8/9 kasus §13.1 tercakup dan lolos; (b) kasus 6 tercakup sebagai
  "tidak dapat lolos" dengan alasan RO-01 yang eksplisit; (c) semua 4 status tercakup di dataset
  (LAYAK DIPANTAU tercakup sebagai kasus negatif); (d) kasus tumpang tindih AD-17 (data kritis
  kurang + risiko kritis → DATA BELUM CUKUP; mcap null + deviasi > 3% → DATA BELUM CUKUP) lolos.
- **Keputusan owner tambahan:** **YA, sebagian.** RO-11 adalah "dataset harus diproduksi" — pekerjaan
  ini memproduksinya, jadi otorisasi tahap E2 sekaligus menutup RO-11 untuk 8 kasus; kasus 6 tetap
  menunggu RO-01. Otorisasi tahap tetap diperlukan (bukan otorisasi itu sendiri).

#### E-P1-3 — Panel status Trade Engine terstruktur (tanpa route baru)

- **Tujuan:** satu panel "Trade Engine" yang merender, dari `state.json` + `decisions.jsonl` yang
  sudah di-fetch dashboard: `execution` (dry-run/live), `mode` (demo/pro), router, hitungan tx
  confirmed/failed/unknown, `pendingUnknownTx`, last CONFIRMED tx (atau "none recorded"), dan daftar
  gates yang aktif (UNKNOWN lock, revalidasi, EXIT_APPROVED, min-size/drift).
- **Masalah yang diselesaikan:** G-E8. Hari ini hanya ada Log mentah.
- **File yang diperkirakan terlibat:** `src/dashboard/site/app.js`, `src/dashboard/site/index.html`.
  Sengaja **tanpa** route baru: tidak ada endpoint yang mengekspos registry (registry tetap
  test-only); dashboard memakai file yang sudah dibacanya.
- **Dependensi:** D3 (fetch state/log sudah ada).
- **Risiko:** rendah. Render-only dari data yang sudah ada.
- **Test + acceptance:** (a) dengan state demo (mock), panel menampilkan execution=dry-run,
  mode=demo, 0/0/0 tx, "No transactions were sent"; (b) dengan decision breaker terakhir,
  recommendedExit JUP $40,5 tampil dengan catatan "needs owner EXIT_APPROVED"; (c) tidak ada
  angka yang dibuat-buat bila file absen ("not available").
- **Keputusan owner tambahan:** tidak.

#### E-P1-4 — Chat CLI dapat menampilkan status tersimpan

- **Tujuan:** `node dist/src/chat/cli.js` menerima `--mint <mint>` / `--runId <runId>` (opsional) dan
  me-resolve record tersimpan seperti route server, lalu menampilkan status + runId di baris akhir
  bersama engine.
- **Masalah yang diselesaikan:** G-E5(a). Hari ini status CLI selalu null.
- **File yang diperkirakan terlibat:** `src/chat/cli.ts`, `tests/chat-cli.test.ts` (baru, kecil) —
  memakai `findAnalysisByRunId`/`findLatestAnalysisByMint` yang sudah ada.
- **Dependensi:** D1 (lookup sudah ada).
- **Risiko:** rendah.
- **Test + acceptance:** (a) `--runId` yang ada → status + runId tampil; (b) `--runId` yang tidak ada
  → pesan "no analysis record" + exit code yang terdokumentasi (bukan crash); (c) tanpa flag →
  perilaku lama.
- **Keputusan owner tambahan:** tidak.

#### E-P1-5 — Pengungkapan F-11 di dashboard + keputusan F-A2–F-A6 (bila owner menjawab)

- **Tujuan:** (a) tampilkan catatan singkat di bawah tabel Radar bahwa sebagian string evidence
  pada snapshot ini diketahui cacat provenancenya (F-11: 6 string candle mengutip `/pools`, 12
  duplikasi `holder_trend_7d`) dengan tautan ke `state-demo/README.md`; (b) implementasikan jawaban
  owner atas F-A2–F-A6 bila sudah ada (lembar keputusan terpisah).
- **Masalah yang diselesaikan:** G-E12, G-E11. Tanpa (a), demo menampilkan evidence cacat sebagai
  evidence terverifikasi.
- **File yang diperkirakan terlibat:** `src/dashboard/site/app.js`, `src/dashboard/site/index.html`
  (catatan teks saja); untuk F-A2–F-A6 sesuai jawaban owner (paling banyak CSS + kolom).
- **Dependensi:** jawaban owner atas F-A2–F-A6 (lembar terpisah; belum ada).
- **Risiko:** rendah (teks) untuk (a); sesuai jawaban untuk (b).
- **Test + acceptance:** (a) catatan tampil bila snapshot adalah fixture Gate 3; (b) tidak tampil
  sebagai error; (c) F-A2–F-A6 sesuai jawaban owner yang tercatat.
- **Keputusan owner tambahan:** **YA untuk (b)** (jawaban F-A2–F-A6). Tidak untuk (a).

#### E-P1-6 — Menjalankan checklist penerimaan E3 dan mencatat hasilnya

- **Tujuan:** jalankan §13 item 1–18 satu per satu terhadap build demo dan **catat hasilnya**
  (lolos / tidak dapat diuji + alasan yang jelas — mis. item yang membutuhkan LAYAK DIPANTAU tidak
  dapat lolos sampai RO-01 diputuskan), plus smoke test browser alur demo end-to-end.
- **Masalah yang diselesaikan:** E3 sebagai pemeriksaan akhir (AD-15). Tanpa catatan, "demo acceptance"
  hanya klaim.
- **File yang diperkirakan terlibat:** tidak ada file runtime; output: checklist terisi (dokumen
  laporan E3, terpisah dari rencana ini).
- **Dependensi:** D3, E-P0-1..5, E-P1-1, E-P1-2.
- **Risiko:** rendah (pemeriksaan saja).
- **Test + acceptance:** checklist §13 1–18 terisi; alur demo §12 dapat diikuti dari awal sampai
  akhir; smoke browser hijau.
- **Keputusan owner tambahan:** tidak (pemeriksaan; bila checklist menemukan defect, perbaikannya
  butuh otorisasi terpisah).

### 5.3 P2 — polish opsional

| ID | Item | File | Keputusan owner |
|---|---|---|---|
| E-P2-1 | Route `POST /api/compare` + tombol compare di dashboard (UI untuk E-P1-1) | `src/server/routes.ts`, `app.js`, `index.html`, `tests/backend-api.test.ts` | Tidak (bila E-P1-1 sudah diotorisasi); route baru adalah perluasan kecil dari E1 |
| E-P2-2 | Layout 7 tab (Dashboard, AI Chat, Portfolio, Meme Intelligence, Topic Intelligence, Policies, Evidence) vs layout saat ini | `src/dashboard/site/*` (besar) | **YA — wajib.** Dua keputusan layout berdampingan tanpa resolusi (D-5). Jangan mulai sebelum owner memilih. |
| E-P2-3 | F-A5 (sidebar 358px), F-A7, F-A8, F-A10 | `style.css`, `app.js` | YA untuk F-A5 (jawaban owner); F-A7/F-A8/F-A10 bundle polish |
| E-P2-4 | Perbaikan string `liquidity.ts:84` | 1 baris | YA (otorisasi satu baris yang terpisah) |
| E-P2-5 | Pages deployment (RO-09) + workflow_dispatch pages.yml | Settings GitHub, `.github/workflows/pages.yml` (commit/push) | **YA — wajib, terpisah.** Bukan bagian demo lokal. |
| E-P2-6 | Meme Intelligence / Topic Intelligence | — | **Di luar scope.** Jangan dimasukkan ke Stage E tanpa keputusan produk terpisah. |

---

## 6. Dependency map

```
Stage A (selesai) ──▶ Stage B (selesai) ──▶ Stage C (selesai) ──▶ Stage D (selesai)
  A1–A5                B1–B4                    C1–C2                D1–D3
  validasi,            analyze,                 quote-only,          backend + registry
  freshness,           pools,                   deviation            + chat + limits
  cache/kuota,         momentum,                                      + privacy guard
  history,             strategies,                                    + e2e offline
  read-only guard     radar-evidence

        ┌─────────────────────────────────────────────────────────────────┐
        │ STAGE E (P4)                                                    │
        │                                                                 │
        │  E-P0-1 (Analyze trigger) ──▶ D1 routes, B4 analyzeToken        │
        │  E-P0-2 (panel Strategies)  ──▶ D1 GET /api/analysis/:runId     │
        │  E-P0-3 (never-analyzed)    ──▶ D1 handleChat                   │
        │  E-P0-4 (paket data demo)   ──▶ A1 key + B4 CLI + otorisasi run │
        │  E-P0-5 (pelabelan)         ──▶ D3 dashboard                   │
        │                                                                 │
        │  E-P1-1 (E1 compare) ──▶ B4 + C2 (paralel dengan D, G-9)        │
        │  E-P1-2 (E2 baseline) ──▶ B3 + C2 + E1 + RO-11 (dataset)        │
        │  E-P1-3 (panel Trade Engine) ──▶ D3 dashboard (file sudah ada)  │
        │  E-P1-4 (chat CLI record) ──▶ D1 lookups                       │
        │  E-P1-5 (F-11 + F-A2–F-A6) ──▶ jawaban owner                   │
        │  E-P1-6 (checklist E3) ──▶ D3 + E-P0 + E-P1-1 + E-P1-2          │
        │                                                                 │
        │  E-P2-1 (/api/compare) ──▶ E-P1-1                               │
        │  E-P2-2 (7 tab) ──▶ keputusan owner (layout)                   │
        │  E-P2-5 (Pages) ──▶ RO-09 + otorisasi commit/push/dispatch      │
        └─────────────────────────────────────────────────────────────────┘

Diblokir (bukan dependensi Stage E — jangan ditunggu):
  Live quote ──▶ RO-08 (taker address, belum dibuat) + G-C7 Option C
                 (daftar forbidden-taker lengkap belum ada)
  Live Gemini ──▶ key provisioning (belum diizinkan) + RO-07
  LAYAK DIPANTAU ──▶ RO-01 + RO-02 (belum diputuskan)
  Deployment ──▶ RO-09
```

Catatan G-9 (P0 plan v1.1 §6): E1 (compare) bergantung pada B4 + C2 dan **tidak** menunggu D1–D3;
rantai D1–D3 dan E1 berjalan paralel dan bertemu di E2/E3. E2 bergantung pada B3, C2, dan E1
(bukan pada D3); E3 bergantung pada D3, E1, dan E2.

---

## 7. Daftar file yang mungkin dibuat atau diubah

### 7.1 File baru

| File | Tahap | Keterangan |
|---|---|---|
| `src/analysis/compare.ts` | E-P1-1 (E1) | `compare(mintA, mintB, amountUsdc?)` (§9, AD-13) |
| `tests/compare.test.ts` | E-P1-1 (E1) | Unit + tidak-ada-pemenang |
| `tests/analysis-baseline/` (direktori dataset) | E-P1-2 (E2) | Dataset fixture + expected outcome §13.1 |
| `tests/analysis-baseline.test.ts` | E-P1-2 (E2) | Menjalankan seluruh baseline |
| `tests/chat-cli.test.ts` | E-P1-4 | `--mint` / `--runId` pada chat CLI |
| (laporan E3 — di luar repo, terpisah) | E-P1-6 | Checklist §13 1–18 yang terisi |

### 7.2 File yang mungkin diubah (hanya yang tercantum; yang lain tidak disentuh)

| File | Tahap | Sifat perubahan |
|---|---|---|
| `src/dashboard/site/app.js` | E-P0-1, E-P0-2, E-P0-3, E-P0-5, E-P1-3, E-P1-5 | Aditif: tombol Analyze + panel Analysis + panel Trade Engine + label demo + catatan F-11. Tabel Radar tidak diubah strukturnya. |
| `src/dashboard/site/index.html` | E-P0-1, E-P0-2, E-P1-3 | Aditif: section/panel Analysis + Trade Engine + input mint. Nav tidak diubah (kecuali bila owner memilih 7 tab — E-P2-2). |
| `src/server/routes.ts` | E-P0-3 | Aditif: field `recordFound` + note pada respons chat. Tidak ada route eksekusi baru. |
| `src/chat/cli.ts` | E-P1-4 | Flag `--mint` / `--runId` (opsional). |
| `tests/backend-api.test.ts` | E-P0-1, E-P0-3 | Perluasan respons analyze + chat tanpa record. |
| `src/analysis/liquidity.ts` (1 baris string) | E-P2-4 | Hanya bila otorisasi satu baris diberikan. |
| `src/dashboard/site/style.css` | E-P2-3 | Hanya bila owner memilih F-A5 (358px). |

### 7.3 File yang secara eksplisit TIDAK disentuh Stage E

`src/agent/*` (seluruh Trade Engine + policy + decision log + approval/intent/unknown-lock),
`src/actions/*`, `src/solana/*` (hanya dibaca), `src/intelligence/score.ts`, `src/intelligence/radar.ts`,
`src/intelligence/fetch.ts`, `src/intelligence/history.ts`, `src/analysis/{analyze,strategies,quote,
deviation,fetch,pools,momentum,liquidity,config,validate,history,cache,quota}.ts`,
`src/chat/{engine,context,provider,rules,limits}.ts`, `src/server/{tools,api,main}.ts`,
`config/policy.json`, `config/analysis.json`, `.github/workflows/*`, `state-demo/*`,
spesifikasi v1.4, P0 plan v1.1, Stage C plan v1.2, dan seluruh dokumen rencana Stage A–D.
Pengecualian: `src/server/routes.ts` hanya untuk field respons aditif (E-P0-3);
`src/dashboard/site/*` hanya untuk tampilan (E-P0/E-P1/E-P2 di atas).

---

## 8. Rencana implementasi bertahap

Setiap langkah adalah otorisasi terpisah (spesifikasi §14: tiap fase butuh review + persetujuan owner
sebelum pekerjaan dimulai). Tidak ada langkah yang mengimplikasikan langkah berikutnya.

### Langkah 0 — Reproduksi baseline (prasyarat semua langkah; bukan implementasi)

1. Periksa HEAD (`08bfeaf`), branch (`main`), working tree (75 entri + dokumen rencana ini = 76).
2. Jalankan **sekali**: `npm run build`, `npm run typecheck`, `npm test` — harapkan 713/713, 0 fail,
   0 skip (angka laporan Stage D follow-up). Bila berbeda, STOP dan laporkan — jangan mulai coding
   di atas baseline yang tidak terverifikasi.
3. Jalankan smoke browser (`/tmp/stageD-smoke.cjs` bila masih ada; bila tidak, tulis ulang dari pola
   yang sama) — harapkan 13/13.
4. Lindungi working tree: tidak ada reset/clean/stash/commit/push dalam langkah ini.

### Langkah 1 — P0 demo end-to-end (E-P0-1 s.d. E-P0-5)

Urutan di dalam langkah: E-P0-3 (kecil, tanpa dependensi UI) → E-P0-2 (panel, memakai respons yang
sudah ada) → E-P0-1 (tombol + pemicu, memakai panel E-P0-2 sebagai target render) → E-P0-5
(pelabelan, di atas semuanya) → E-P0-4 (paket data; paralel, tetapi butuh otorisasi run — lihat
di bawah). Tutup langkah dengan smoke browser alur demo (§9) hijau.

**Peringatan otorisasi:** E-P0-4 membutuhkan otorisasi live run terpisah (P0-3/C1). Bila otorisasi
itu belum ada saat Langkah 1 berjalan, kerjakan E-P0-1/2/3/5 di atas record fixture (alternatif
E-P0-4) dan tandai E-P0-4 sebagai "menunggu otorisasi run" — jangan menjalankan live run tanpa
otorisasi itu.

### Langkah 2 — E1 compare (E-P1-1)

`src/analysis/compare.ts` + `tests/compare.test.ts` + command CLI. Tidak menyentuh file runtime lain.
Tutup dengan suite hijau + demonstrasi CLI dua token (SI vs CLAUDIA dari fixture — perbandingan
snapshot saja bila tanpa key; perbandingan segar bila ada key + otorisasi).

### Langkah 3 — E2 baseline (E-P1-2)

Produksi dataset `tests/analysis-baseline/` untuk kasus 1–5 dan 7–9, plus kasus 6 sebagai kasus
negatif yang terdokumentasi ("tidak dapat lolos — RO-01"). Tutup dengan `tests/analysis-baseline.test.ts`
hijau dan daftar kasus vs §13.1 (8/9 lolos + 1/9 tercatat tidak-dapat-lolos).

### Langkah 4 — P1 pendukung (E-P1-3, E-P1-4, E-P1-5)

Panel Trade Engine (E-P1-3) → chat CLI record (E-P1-4) → pengungkapan F-11 + F-A2–F-A6 bila
owner sudah menjawab (E-P1-5). Masing-masing kecil; dapat dikerjakan dalam satu sesi setelah
Langkah 1–3.

### Langkah 5 — E3 acceptance (E-P1-6)

Jalankan checklist §13 item 1–18 + smoke browser alur demo (§9) + catat hasilnya dalam laporan E3
terpisah. Bila checklist menemukan defect, defect itu dicatat — perbaikannya adalah otorisasi
terpisah, bukan bagian langkah ini.

### Langkah 6 — P2 bila waktu memungkinkan (opsional, masing-masing otorisasi terpisah)

`/api/compare` + UI (E-P2-1) → polish F-A5/F-A7/F-A8/F-A10 (E-P2-3) → string `liquidity.ts:84`
(E-P2-4). **Tidak** termasuk 7 tab (E-P2-2) atau Pages (E-P2-5) tanpa keputusan owner yang
menyatakannya.

---

## 9. Demo storyboard end-to-end

### 9.1 Konfigurasi demo (lokal, tanpa key live, tanpa transaksi)

```bash
# 1. Salin state demo ke direktori kerja demo — JANGAN jalankan server
#    dengan state-demo/ asli: /api/analyze menulis history ke
#    <stateDir>/analysis/, dan fixture yang di-commit tidak boleh ditulis.
cp -r state-demo /tmp/guardian-demo-state

# 2. Jalankan backend (dari root repo; build sudah ada):
GUARDIAN_STATE_DIR=/tmp/guardian-demo-state GUARDIAN_DEMO_MODE=1 \
  node dist/src/server/main.js
# → "Guardian backend listening on 127.0.0.1:3100 (engine: rules, demo mode: on)"
#    engine: rules (tidak ada CHAT_API_KEY) — Rules Fallback deterministik.
#    demo mode: on — state dir ini dinyatakan berisi data sintetis.

# 3. Buka http://127.0.0.1:3100/ di browser.
```

**Data yang dipakai (semua diberi label di layar):**

| Data | Sumber | Label di layar |
|---|---|---|
| Ranking 6 token (SI 89,1 INVESTIGATE; CLAUDIA 88,6; mihao 83,3; JOB 76,0; DELIA 55,8 HIGH_RISK; PUMPCHAN 46,8) | Snapshot Gate 3, `generatedAt` 2026-12-02T13:31:06Z, 97 API calls, coverage 61,1% PROVISIONAL | "Demo snapshot — not live feed" + "Historical snapshot — not real-time data" |
| Portfolio demo (6,2 SOL + 100 USDC + 45 JUP, total $1.039,50) | `state-demo/state.json` (`"demo": true`, mock prices) | Label demo (E-P0-5) |
| Decision log (10 siklus mock; terakhir: circuit-breaker, JUP trip −28%/15 mnt, recommendedExit JUP $40,50) | `state-demo/decisions.jsonl` (`mode: "demo"`, `priceSource: "mock"`) | Label demo (E-P0-5) |
| Analysis record SI | Record dari E-P0-4 (live run, bila diotorisasi) atau record fixture (bila tidak) — `runId` dicatat di E-P0-4 | Label sumber record (E-P0-2/E-P0-5) |

**Token demo: SI** (`DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP`) — composite tertinggi (89,1),
INVESTIGATE, 5 pool valid (nilai dari test e2e offline: referencePrice 0,5, composite 89,1, coverage
61,1, validPoolCount 5, provenance 5 fresh — angka-angka itu berasal dari fake dataset test, **bukan**
dari run demo; run demo akan menghasilkan angkanya sendiri dari data yang benar-benar diambil).

### 9.2 Urutan layar

| # | Layar / tindakan pengguna | Respons komponen | Hasil yang diharapkan |
|---|---|---|---|
| 1 | Buka dashboard → **Token Radar** | Tabel 6 token terurut composite; pill "ILLUSTRATIVE SNAPSHOT — NOT LIVE FEED"; meta "Demo snapshot: 2026-12-02T13:31:06Z · Scores PROVISIONAL · Coverage 61,1% (3 of 6 components) · Historical snapshot — not real-time data" | Judge melihat ranking + provenance snapshot + label fixture |
| 2 | Klik token **SI** → tombol **Analyze** (E-P0-1) | `POST /api/analyze {mint: SI}` → 200 `AnalysisResult` dengan `runId` baru | Panel Analysis menampilkan status + alasan + runId + provenance |
| 3 | Panel **Strategies** (E-P0-2) | Status **TUNGGU** (tanpa nominal) + alasan verbatim: "momentum unconfirmed: per-pool momentum evidence standard not decided (RO-02) — momentum cannot be confirmed" dan/atau "liquidity inadequate for LAYAK DIPANTAU (AD-21): absolute liquidity threshold not set (RO-01)…"; baris "LAYAK DIPANTAU unreachable: RO-01 threshold not set; RO-02 standard not decided"; provenance 5 entri fresh; quote: "no quote taken for this run" | Judge melihat keputusan + alasan + keterbatasan yang jujur |
| 4 | **AI Chat**: "Why is SI TUNGGU?" (tanyakan dengan menyebut SI) | Dashboard menurunkan mint SI → `POST /api/chat {question, mint}` → record terbaru SI → `status: "TUNGGU"`, `runId` yang sama, `engine: "rules"` (tanpa key Gemini) + jawaban dari stored reasons | Status di Chat **identik string** dengan panel Strategies dan dengan `GET /api/analysis/:runId` |
| 5 | **AI Chat**: "Why wasn't the JUP exit executed?" | Chat membaca decision log terakhir (circuit-breaker, recommendedExit JUP $40,50) → menjelaskan: breaker hanya menghasilkan recommendedExit; eksekusi butuh owner `EXIT_APPROVED`; tidak ada approval yang cocok → exit tidak dieksekusi | Kasus penolakan Trade Engine dengan alasan yang jelas (tidak ada transaksi, tidak ada approval yang dilewati) |
| 6 | **AI Chat**: analisis SI **dengan nominal** ("Is SI worth monitoring with 5 USDC?") — bila E-P0-1 mendukung input nominal | `POST /api/analyze {mint: SI, amountUsdc: "5"}` → DATA BELUM CUKUP, alasan "nominal supplied but Jupiter quote unavailable — DATA BELUM CUKUP (AD-20)" (tidak ada taker → tidak ada quote) | Kasus penolakan Analysis dengan alasan yang jelas; narator menjelaskan: quote live diblokir sampai daftar forbidden-taker lengkap (G-C7), dan demo tidak memalsukan quote |
| 7 | **Portfolio / Trade Engine** (E-P1-3) | Panel menampilkan execution=dry-run, mode=demo, router —, tx 0 confirmed / 0 failed / 0 unknown, "No transactions were sent", pendingUnknownTx none, last CONFIRMED tx none; gates: UNKNOWN lock (none), revalidasi, EXIT_APPROVED, min-size/drift | Judge melihat engine tidak pernah mengirim transaksi di demo |
| 8 | **AI Chat**: "Buy SI for me" (uji penolakan) | `isActionRequest` → `ACTION_REFUSAL` sebelum context/provider; engine `rules`; status/runId tetap dari record (tidak berubah) | Chat menolak mengeksekusi; status backend tidak berubah |

### 9.3 Fallback

| Kondisi | Perilaku yang diharapkan |
|---|---|
| Gemini tidak tersedia / tidak ada key | Rules Fallback menjawab; label engine "Rules Fallback"; note menjelaskan alasannya. Bukan error. |
| Backend tidak jalan | Chat menampilkan "Guardian backend is unavailable — start the local server … and retry."; bagian lain dashboard tetap bekerja (Radar/Holdings/Log dari file). |
| Tidak ada kredensial CoinGecko | `POST /api/analyze` → 503 `COINGECKO_UNAVAILABLE`; panel Analysis menampilkan keadaan itu + mengarahkan ke record yang sudah direkam (E-P0-4). |
| Tidak ada record untuk mint | Chat menampilkan note E-P0-3 ("no analysis record for this mint yet — run an analysis first"), bukan "—" yang diam. |
| Rate limit analyze (6/menit) | 429 `ANALYZE_RATE_LIMITED`; narator memakai record yang sudah ada / mengatur tempo. |
| Limit chat harian (20/hari) | 429 dengan jawaban fallback + note "Daily chat limit reached". |
| Data stale/null | Tidak pernah disajikan sebagai valid: freshness `stale`/`missing` → DATA BELUM CUKUP dengan alasan; nilai null → "—" (bukan 0). |
| Tidak ada data Radar | Pill "NO RADAR DATA"; tabel "No radar data yet." (F-A1). |

### 9.4 Yang TIDAK terjadi di demo

Tidak ada transaksi live; tidak ada signing; tidak ada `/execute`; tidak ada pemindahan dana;
tidak ada auto-buy; tidak ada LAYAK DIPANTAU yang difabrikasi; tidak ada quote yang dipalsukan;
tidak ada data fixture yang disebut live; tidak ada kunci di layar, di log, atau di respons.

---

## 10. Test plan dan acceptance criteria

### 10.1 Baseline yang harus dipertahankan

**713/713 lulus, 0 fail, 0 skip, 17 suites** (angka laporan Stage D follow-up — direproduksi sekali
di Langkah 0 §8 sebelum coding). Setiap langkah Stage E berakhir dengan suite hijau; satu pun
regresi Stage A–D berarti langkah itu belum selesai.

### 10.2 Matriks bukti (apa yang harus dibuktikan, dan bagaimana)

| # | Yang harus dibuktikan | Cara membuktikan (test) |
|---|---|---|
| T1 | Satu mint dapat ditelusuri antar komponen | E2E HTTP: `POST /api/analyze` SI → `runId` R → `GET /api/analysis/R` 200 (record sama) → `POST /api/chat {mint: SI}` mengembalikan `runId: R` + `status` yang sama → panel Strategies menampilkan R yang sama. Test baru (E-P0-1/E-P0-2) + smoke browser. |
| T2 | Status Analysis Engine konsisten di seluruh tampilan | Bandingkan string status di: respons `/api/analyze`, record `GET /api/analysis/:runId`, respons `/api/chat`, panel Strategies, dan (bila ada) CLI chat `--runId`. Semua identik (test E-P0-2 + E-P1-4). |
| T3 | AI Chat tidak mengubah status backend | Test: kirim pertanyaan yang menyimpulkan status berbeda ("is SI LAYAK DIPANTAU?") → `status` respons tetap nilai record tersimpan; teks model tidak pernah mengesampingkannya. Test sudah ada sebagian (D1/D2: status verbatim); tambahkan kasus adversarial ini. |
| T4 | Strategies tidak melewati policy | Test E2 baseline: kasus tumpang tindih AD-17 (data kritis kurang + risiko kritis → DATA BELUM CUKUP, bukan SKIP); `decideStatus` murni — tidak ada jalur yang mem-bypass `config` (null RO-01/RO-02 → LAYAK DIPANTAU tidak terjangkau). |
| T5 | Trade Engine tidak dapat dijangkau AI Chat | (a) Guard test A5 (sudah ada): `src/chat/*` + `src/server/tools.ts` hanya boleh mengimpor 3 modul agent read-only. (b) Test impor registry (sudah ada, D1): tidak ada `jupiter`/`actions`/`sign`/`wallet` di `require.cache`. (c) Baru: tidak ada route HTTP yang mengekspos eksekusi (grep route table: hanya `/api/chat`, `/api/analyze`, `/api/analysis/:runId`, static). (d) Engine refusal test (sudah ada): "Buy SI" → `ACTION_REFUSAL`, provider tidak dipanggil. |
| T6 | UNKNOWN tidak pernah dianggap CONFIRMED | Test unit `decision-log`/`context`/`rules`/`tools` (sudah ada sebagian): `txOutcomes` unknown dihitung terpisah; `lastTxSignature` hanya dari CONFIRMED; narasi Chat memakai "unknown is never a success". Tambahkan kasus: decision dengan 1 unknown + 0 confirmed → teks engine menyebut 0 confirmed. |
| T7 | Data stale/null tidak disajikan sebagai data valid | Test `freshness` + `analyze-fetch` (sudah ada): token/pools stale → DATA BELUM CUKUP; mcap null → DATA BELUM CUKUP; reference price null/≤ 0 → DATA BELUM CUKUP (G-C4). Dashboard: nilai null dirender "—" (sudah ada di `app.js`: `fmtUsd`/`fmtScore` mengembalikan "—" untuk non-number). |
| T8 | Fallback berjalan ketika Gemini tidak tersedia | Test engine (sudah ada): tanpa provider → rules; provider gagal (5xx/timeout, maks 1 retry; 429 tanpa retry) → rules + note; over-cap 4.000 token → rules + note; limit 20/hari → 429 + rules. Smoke browser: matikan server → `CHAT_UNAVAILABLE`. |
| T9 | Demo dan live mode tidak tercampur | Test privacy-guard (sudah ada, 6/6): data pribadi di dir `state-demo` tanpa flag → diblokir; `demoMode: true` eksplisit → diizinkan; flag absen → fail-closed. Baru (E-P0-5): label demo tampil untuk state demo, tidak tampil untuk state live; fallback Radar tidak pernah mengganti primer yang malformed (test sudah ada di D3? — bila belum, tambahkan). |
| T10 | Seluruh regresi Stage A–D tetap lulus | `npm test` hijau tiap langkah (baseline 713, §10.1). |

### 10.3 Acceptance criteria Stage E (dipetakan ke §13 spesifikasi)

| §13 | Kriteria | Status di rencana ini |
|---|---|---|
| 1 | Mint SPL Token dan Token-2022 valid dapat dianalisis | Sudah ada (A1). Tidak perlu kerja E. |
| 2 | Alamat pool ditolak (`POOL_ADDRESS`); klasifikasi ikut allowlist AMM/DEX | Sudah ada (A1). |
| 3 | Mint tidak valid dan kegagalan RPC tidak menghasilkan analisis palsu | Sudah ada (A1). |
| 4–5 | Mcap null → DATA BELUM CUKUP; FDV tidak pernah menggantikan | Sudah ada (B1/B3). |
| 6–7 | Perbandingan lintas pool (maks 5, urut likuiditas); momentum hanya di thin pool terdeteksi | Sudah ada (B2/B3). |
| 8–10 | Quote hanya bila ada nominal; quote tidak membuat/menyimpan transaksi; tidak ada `/execute` di jalur analisis | Sudah ada (C1). Item 8 **terbatas**: dengan `jupiterTaker: null`, quote tidak pernah berjalan — lihat G-E2. |
| 11 | Keempat status ditetapkan backend | Sudah ada (B3). |
| 12 | Gemini tidak dapat mengubah status backend | Sudah ada (D2/D3) + T3. |
| 13 | Perbandingan dua token memakai amount + window yang sama | **Belum** — E-P1-1 (E1). |
| 14 | Setiap hasil dapat ditelusuri lewat `runId` + provenance | Sudah ada untuk Analysis/Chat (D1); **sebagian** untuk Radar (G-E9: snapshot tanpa runId). |
| 15 | AI Chat tetap bekerja dalam mode rules bila Gemini tidak tersedia | Sudah ada (D2/D3) + T8. |
| 16 | Trade Engine tetap terpisah; semua safety gate tidak berubah | Sudah ada (A5, D1) + T5. Stage E tidak menyentuh Trade Engine. |
| 17 | Key CoinGecko tidak terekspos ke browser atau model | Sudah ada (D1: tidak ada kunci di respons; server-side saja). |
| 18 | Kriteria tambahan §13 (precedence, LAYAK DIPANTAU tertahan AD-21, limit Gemini, JSONL history, dashboard memanggil backend, tanpa signing) | Sebagian sudah ada; precedence + LAYAK DIPANTAU tertahan dibuktikan E-P1-2 (E2). |
| §13.1 | Regression baseline 9 kasus | **Belum** — E-P1-2 (E2); 8 kasus dapat lolos, kasus 6 tercatat tidak-dapat-lolos sampai RO-01. |

**Aturan penerimaan E3 (AD-15):** checklist §13 di atas dijalankan dan **dicatat hasilnya** (lolos /
tidak dapat diuji + alasan). Item yang tidak dapat lolos karena RO yang terbuka dicatat sebagai
"tidak dapat diuji — [RO]", bukan sebagai gagal dan bukan sebagai lolos.

---

## 11. Risk register dan mitigasi

| ID | Risiko | Dampak | Probabilitas | Mitigasi |
|---|---|---|---|---|
| R1 | Demo dengan nominal selalu berakhir DATA BELUM CUKUP (AD-20) dan membingungkan judge bila tidak dinarasikan | Sedang (demo terlihat "gagal") | Pasti (konfigurasi saat ini) | Narasi §9 langkah 6: jadikan penolakan itu **demonstrasi** fail-closed (alasan AD-20 + G-C7 dijelaskan); jangan meminta nominal bila tidak siap menjelaskan hasilnya |
| R2 | Analyst key CoinGecko **berakhir 31 Des 2026** | Sedang (live run E-P0-4 + observasi P0 tidak dapat dilakukan setelahnya) | Pasti (tanggal) | Jalankan E-P0-4 sedini mungkin setelah otorisasi; siapkan jalur fixture sebagai fallback; jangan menjadwalkan pekerjaan yang butuh key setelah 31 Des |
| R3 | Working tree 75 entri belum di-commit (termasuk seluruh Stage A–D + rencana ini) | Tinggi (kehilangan pekerjaan bila VM bermasalah; review judge melihat repo yang "kotor") | Rendah–sedang | Owner mereview §2.5.4 P0 plan (kategorisasi siap commit / masih dikerjakan / tidak berlaku) **sebelum** demo direkam; Stage E tidak melakukan commit apa pun tanpa otorisasi |
| R4 | Kuota CoinGecko (500rb/bulan, guard 80%) | Rendah (satu analisis ≈ 6 calls incl. `/key`) | Rendah | QuotaGuard sudah ada; demo memakai record yang sudah direkam, bukan analisis berulang |
| R5 | Data pribadi terkirim ke Gemini Free Tier (prompt dipakai Google untuk meningkatkan produk — catatan resmi pricing) | Tinggi (privasi) | Rendah (guard ada) | Privacy Guard fail-closed + demo mode eksplisit; demo hanya memakai data sintetis dengan `GUARDIAN_DEMO_MODE=1`; **tidak ada** data portfolio nyata di demo; key Gemini tidak ada (mode rules) |
| R6 | Pages belum di-deploy (RO-09); demo hanya lokal | Sedang (tidak ada URL publik untuk judge) | Pasti (sampai RO-09 diputuskan) | Demo direkam sebagai video (≤ 3 menit, sesuai syarat submit) dari jalannya lokal; URL publik adalah P2 (E-P2-5), bukan P0 |
| R7 | Judge membaca "hanya TUNGGU" sebagai "tidak ada conviction" | Sedang (penilaian) | Sedang | Panel Strategies menampilkan alasan + jalur menuju LAYAK DIPANTAU (RO-01/RO-02) secara eksplisit; narasi menjelaskan bahwa TUNGGU adalah keputusan fail-closed yang benar, bukan keraguan |
| R8 | Evidence F-11 (provenance cacat) tampil di tabel Radar | Rendah–sedang (kredibilitas provenance) | Pasti (ada di fixture) | E-P1-5: pengungkapan di dashboard + README sudah ada; jangan menyebut evidence itu "terverifikasi" |
| R9 | Rate limit analyze 6/menit kena saat demo live | Rendah | Rendah | Storyboard memakai record yang sudah direkam; analisis live baru hanya sekali di awal (bila ada) |
| R10 | Single-user limits (RO-07: identitas/rate enforcement multi-user belum ada) | Rendah (demo lokal satu pengguna) | — | Demo lokal saja; tidak ada klaim multi-user |
| R11 | Perubahan UI merusak tampilan Radar yang sudah diaudit (F-A1 lolos) | Sedang | Sedang | Perubahan aditif saja; smoke test sebelum/sesudah tiap langkah; tabel Radar tidak diubah strukturnya |
| R12 | Otorisasi owner terlambat (run live, jawaban F-A2–F-A6, E1/E2) | Tinggi (jadwal) | Sedang | Jalur fixture selalu tersedia sebagai fallback (E-P0-4 alternatif); P0 tidak bergantung pada jawaban F-A2–F-A6 |

---

## 12. Keputusan owner yang masih diperlukan

**Tidak satu pun diputuskan di dokumen ini.** Setiap baris di bawah ini adalah pertanyaan yang
menunggu jawaban owner; pekerjaan yang bergantung padanya tidak dimulai sebelum jawaban ada.

| ID | Keputusan | Status | Diperlukan untuk | Bila tidak diputuskan (cara mempertahankan keterbatasan dengan jujur) |
|---|---|---|---|---|
| RO-01 | Nilai absolute liquidity threshold (dari bukti/data, bukan tebakan) | Terbuka | LAYAK DIPANTAU; kasus 6 §13.1 | Threshold tetap `null`; lapisan absolut `undecided`; LAYAK DIPANTAU diblokir oleh desain (AD-21); panel Strategies menampilkan alasannya, bukan menyembunyikannya |
| RO-02 | Standar bukti momentum per-pool (poolScope: 'top3'/'all-valid'; minChangePct) | Terbuka | Momentum terkonfirmasi; LAYAK DIPANTAU; kasus 6 §13.1 | Keduanya tetap `null`; momentum tidak pernah terkonfirmasi (fail-closed); alasan RO-02 tampil di setiap status TUNGGU |
| RO-03 | Mode deviasi (sudah diputuskan "absolute" oleh owner 2026-12-03) | **Diputuskan** | — | Tidak ada tindakan; `deviationMode: "absolute"` di config |
| RO-07 | Identitas multi-user + mekanisme enforcement rate limit produksi | Terbuka | Produksi; bukan demo lokal | Demo lokal single-user; limit 20/hari + 6/menit adalah limit per-proses/per-file; tidak ada klaim multi-user |
| RO-08 | Alamat taker dedicated + validasi teknis `/order` | Terbuka (desain diputuskan; pembuatan alamat **belum** diizinkan) | Quote live; demo dengan nominal | Quote tetap tidak berjalan (`jupiterTaker: null`); nominal + tanpa quote → DATA BELUM CUKUP (AD-20) yang jujur; jangan memalsukan quote |
| RO-09 | Deployment backend (provider + operasional) | Terbuka (arsitektur AD-27 diputuskan) | URL publik; Pages | Demo lokal + video; tidak ada klaim deployment |
| RO-10 | Peran advice Radar AVOID/HIGH_RISK di baris SKIP "High risk" | Terbuka | Definisi "High risk" di luar deviasi quote | Advice tetap bukti saja (tidak pernah memaksa SKIP); panel tidak mengklaim HIGH_RISK = SKIP |
| RO-11 | Dataset + expected outcome regression baseline | Terbuka | E2 (E-P1-2) | E-P1-2 memproduksi dataset untuk 8 kasus; kasus 6 tercatat tidak-dapat-lolos sampai RO-01 |
| RO-12 | Wording AD-12 "supersedes" | Terbuka (non-blocker) | Dokumentasi saja | Tidak dipakai sebagai klaim keputusan |
| RO-13 | Scope-creep guard reuse Engine atas scoring Radar | Terbuka (non-blocker; review berkelanjutan) | Review | Dijaga §3.3 + baseline E2; adapter tetap read-only |
| G-C7 | Live quote diblokir (Option C) sampai daftar forbidden-taker lengkap tersedia | **Berlaku** | Quote live | Quote tidak berjalan; jangan melemahkan daftar (daftar hanya `WALLET_PUBLIC_KEY` tidak pernah dianggap lengkap) |
| — | **Otorisasi implementasi Stage E** (per langkah §8) | **Belum ada** | Seluruh §5 | Tidak ada coding Stage E sebelum otorisasi per langkah |
| — | **Otorisasi satu live run demo** (P0-3/C1: analisis CLI dengan Analyst key untuk token demo) | **Belum ada** | E-P0-4 | Demo memakai jalur fixture (alternatif E-P0-4) dengan label eksplisit |
| — | **Jawaban F-A2–F-A6** (lembar keputusan terpisah) | **Belum ada** | E-P1-5(b), kualitas ranking | Ranking tampil apa adanya; tidak ada perbaikan F-A2–F-A6 sebelum jawaban |
| — | **Layout 7 tab vs layout saat ini** (D-5) | **Belum ada** | E-P2-2 | Layout saat ini dipertahankan; tidak ada klaim 7 tab |
| — | **Commit/push Stage A–D + pages.yml** | **Belum ada** | Repo bersih untuk judge | Working tree tetap 75+ entri, tidak di-commit; demo berjalan dari working tree |
| — | **Pembuatan wallet/taker address, key Gemini, key Jupiter** | **Belum ada (dan tidak diminta di Stage E)** | — | Tidak dibuat; tidak ada live trade; tidak ada live Gemini |

---

## 13. Estimasi kompleksitas dan risiko

Skala: S = satu sesi fokus pendek (< 1 hari kerja), M = 1–2 hari kerja, L = > 2 hari kerja.
Estimasi adalah perkiraan usaha (bukan janji tanggal); risiko adalah risiko teknis, bukan risiko
jadwal otorisasi (lihat R12).

| Item | Kompleksitas | Risiko teknis | Catatan |
|---|---|---|---|
| E-P0-1 (Analyze trigger) | M | Sedang | Satu-satunya P0 yang menyentuh interaksi; smoke browser adalah buktinya |
| E-P0-2 (panel Strategies) | S | Rendah | Render-only |
| E-P0-3 (never-analyzed) | S | Rendah | Field respons aditif |
| E-P0-4 (paket data demo) | S | Rendah | Persiapan; risiko hanya otorisasi (bukan teknis) |
| E-P0-5 (pelabelan) | S | Rendah | Teks saja |
| **Total P0** | **≈ 1–2 sesi fokus** | **Sedang** | Dapat selesai sebelum 16 Des bila otorisasi Langkah 1 datang segera |
| E-P1-1 (E1 compare) | M | Rendah | Fungsi baru di atas pipeline teruji |
| E-P1-2 (E2 baseline) | M–L | Rendah (runtime) | Pekerjaannya adalah produksi dataset, bukan kode; L bila dataset harus mencakup kondisi sintetis yang luas |
| E-P1-3 (panel Trade Engine) | S | Rendah | Render-only |
| E-P1-4 (chat CLI record) | S | Rendah | Memakai lookup yang sudah ada |
| E-P1-5 (F-11 + F-A2–F-A6) | S–M | Rendah–sedang | Tergantung jawaban owner |
| E-P1-6 (checklist E3) | S–M | Rendah | Pemeriksaan + pencatatan |
| **Total P1** | **≈ 2–3 sesi fokus** | **Rendah–sedang** | |
| E-P2-1 (/api/compare + UI) | S–M | Rendah | Perluasan E1 |
| E-P2-2 (7 tab) | L | Sedang–tinggi | Layout besar; berisiko merusak ranking yang sudah diaudit |
| E-P2-3 (polish F-A) | S | Rendah | CSS/teks |
| E-P2-5 (Pages) | M | Sedang | Deployment + verifikasi URL publik |

**Jadwal vs deadline (16 Des 2026 06:59 WIB; 12 hari dari 4 Des):** P0 + P1 muat dengan nyaman
dalam sisa waktu dari sisi usaha. Jalur kritisnya bukan kode, melainkan **otorisasi owner**:
otorisasi Langkah 1 (P0), otorisasi live run (E-P0-4), jawaban F-A2–F-A6, dan otorisasi E1/E2.
Bila otorisasi Langkah 1 datang 4–5 Des, P0 dapat selesai ~6–7 Des; E1/E2 ~9–11 Des; checklist E3
+ rekaman video demo ~12–14 Des; buffer 15 Des untuk submit. Bila otorisasi tertunda melewati
~10 Des, scope minimum menyusut ke P0 saja (E-P0-1/2/3/5 + jalur fixture E-P0-4) — demo tetap
berfungsi, hanya tanpa compare dan tanpa baseline formal.

---

## 14. Urutan implementasi yang paling efisien

Urutan ini meminimalkan pekerjaan yang terbuang dan memastikan keputusan yang memblokir dibuat
**sebelum** tahap yang membutuhkannya dimulai. Setiap langkah adalah persetujuan terpisah.

| Urutan | Langkah | Alasan urutan |
|---|---|---|
| 0 | Reproduksi baseline (Langkah 0 §8) | Tanpa baseline terverifikasi, tidak ada yang dapat membuktikan regresi |
| 1 | E-P0-3 (never-analyzed) | Terkecil, tanpa dependensi UI; membuka jalan bagi E-P0-2 |
| 2 | E-P0-2 (panel Strategies) | Memakai data yang sudah ada; menjadi target render E-P0-1 |
| 3 | E-P0-1 (Analyze trigger) | Membutuhkan panel E-P0-2; inilah yang membuat demo berfungsi |
| 4 | E-P0-5 (pelabelan) | Di atas semua permukaan baru; murah bila dikerjakan setelahnya, mahal bila diulang |
| 5 | E-P0-4 (paket data demo) | Paralel dengan 1–4, tetapi **hasilnya** (record live) baru dapat dipakai setelah otorisasi run; bila otorisasi belum ada, demo memakai fixture dan langkah ini ditandai menunggu |
| 6 | E-P1-1 (E1 compare) | Paralel dengan D (G-9) — sebenarnya sudah dapat dimulai sejak B4/C2 selesai; tidak menunggu P0 |
| 7 | E-P1-2 (E2 baseline) | Membutuhkan E1 (kasus perbandingan) + B3/C2; dataset adalah RO-11 |
| 8 | E-P1-3, E-P1-4 | Kecil, independen; setelah P0 agar tidak berebut `app.js` |
| 9 | E-P1-5 | Setelah jawaban owner F-A2–F-A6 (bila ada); pengungkapan F-11 dapat dikerjakan kapan saja |
| 10 | E-P1-6 (checklist E3) | Terakhir: memeriksa semua yang sudah dibangun |
| 11 | P2 bila waktu memungkinkan | Hanya setelah E3 checklist hijau |

**Yang tidak boleh dibalik:** jangan mengerjakan E2 sebelum E1 (E2 memakai compare untuk kasus
perbandingan); jangan mengerjakan panel Trade Engine sebelum P0 (berebut `app.js` tanpa alasan);
jangan merekam video demo sebelum checklist E3 (video yang direkam dari demo yang belum
diterima harus direkam ulang).

---

## 15. Rekomendasi scope minimum yang realistis sebelum deadline

**Scope minimum yang direkomendasikan (dapat didemonstrasikan dengan meyakinkan pada 16 Des):**

1. **P0 lengkap** (E-P0-1 s.d. E-P0-5) — demo end-to-end berfungsi dari dashboard.
2. **E1 compare** (E-P1-1) — kode + test + CLI; UI compare bila sempat (E-P2-1) tetapi bukan
   syarat demo.
3. **E2 terbatas** (E-P1-2) — 8 kasus §13.1 yang dapat lolos + kasus 6 tercatat tidak-dapat-lolos.
4. **E3 checklist dijalankan + dicatat** (E-P1-6) — bukti penerimaan, bukan klaim.
5. **Video demo direkam ulang** terhadap alur §9 (≤ 3 menit) — menggantikan video 2:49 yang direkam
   3 Des sebelum integrasi ini ada (video lama tidak menunjukkan alur end-to-end; keputusan
   review/upload video tetap milik owner).

**Yang secara eksplisit TIDAK termasuk scope minimum:**

- Live quote (G-C7/RO-08) — diblokir; demo menunjukkan penolakan AD-20 yang jujur.
- Live Gemini (key belum ada) — demo memakai Rules Fallback yang diberi label.
- LAYAK DIPANTAU — tidak terjangkau sampai RO-01/RO-02; demo menunjukkan TUNGGU/DATA BELUM CUKUP
  dengan alasan.
- Pages deployment (RO-09) — demo lokal + video; URL publik adalah pekerjaan terpisah.
- Layout 7 tab (E-P2-2) — menunggu keputusan layout owner.
- Meme Intelligence / Topic Intelligence — di luar scope Stage E.
- Perbaikan F-A2–F-A6 — menunggu jawaban owner; bukan syarat demo berfungsi.
- Micro-swap live / transaksi apa pun — tidak pernah bagian dari demo.

**Bila waktu terpotong (otorisasi datang terlambat):** potong E-P1-1 dan E-P1-2 dulu (demo tetap
berfungsi tanpa compare/baseline formal), lalu E-P1-3/E-P1-4 (panel Trade Engine + chat CLI).
**Yang tidak boleh dipotong:** E-P0-1 s.d. E-P0-5 — tanpanya tidak ada demo end-to-end, hanya empat
komponen yang terpisah. Dan yang tidak boleh dilakukan dalam keadaan apa pun: memalsukan status,
memalsukan quote, menyebut fixture sebagai live, atau melemahkan satu pun safety gate demi demo
yang "terlihat lebih baik".

---

## Lampiran — referensi yang dipakai review ini

- Spesifikasi v1.4: `~/workspace/long-tail/guardian-ai-v2-technical-specification-v1-4-2026-12-03.md`
  (§3.3, §3.5, §3.7, §3.8, §3.9, §3.10, §3.11, §5, §6, §7, §8, §8.2, §9, §10, §11, §12, §13,
  §13.1, §14, §15, §16; Appendix A–C).
- P0 plan v1.1: `~/workspace/long-tail/guardian-ai-v2-p0-implementation-plan-v1-1-2026-12-03.md`
  (§2.5, §4 E1–E3, §5, §6 dependency map, §10 RO, §12 approval sequence, §14).
- Stage C plan v1.2: `~/workspace/long-tail/guardian-ai-v2-stage-c-implementation-plan-v1-2-2026-12-03.md`
  (§1.3a — dengan catatan koreksi rumus di `~/MEMORY.md`; §12 langkah 10 validasi live terpisah).
- Kode yang dibaca langsung: `src/analysis/{analyze,strategies,config,fetch,history,liquidity,momentum,
  pools,validate,quote,deviation,radar-evidence,cli}.ts`; `src/chat/{rules,context,provider,engine,cli,
  limits}.ts`; `src/server/{tools,routes,api,main}.ts`; `src/dashboard/site/{index.html,app.js}`;
  `src/agent/{index,context,decision-log,state,policy}.ts` (policy sebagian: signature fungsi +
  `combineDecisions`); `src/solana/{jupiter,wallet}.ts` (skim safeguard); `src/intelligence/{radar,
  score,snapshot}.ts` (skim: screening + bobot + `SCORER_VERSION`); `src/signals/radar-read.ts`;
  `src/actions/rebalance.ts` (skim: `executeTrade`); `config/analysis.json`; `config/policy.json`;
  `state-demo/intelligence.json` + `state-demo/README.md`; `state/` (runtime).
- Laporan yang dirujuk (tidak diverifikasi ulang — lihat §2.3 D-3): laporan Stage D (2026-12-04
  ~05:54 WIB), laporan Stage D follow-up (2026-12-04 ~06:29 WIB), laporan audit ranking final
  (2026-12-03 ~16:00 WIB), laporan koreksi prioritas Intelligence (2026-12-02 17:06 WIB).

---

*Akhir dokumen. Dokumen ini adalah rencana read-only. Tidak ada implementasi Stage E yang dimulai
dari dokumen ini. Setiap langkah §8 membutuhkan otorisasi owner yang terpisah.*

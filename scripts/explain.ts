/**
 * AI explanations for the public demo (ex1): one collector step.
 *
 *   CHAT_API_KEY=… node dist/scripts/explain.js [--radar snapshot/radar.json] [--stateDir state] [--out snapshot/explain.json]
 *
 * Reads the radar snapshot the cycle just wrote, asks the chat model
 * for two plain sentences per top token (see src/chat/explain.ts) and
 * writes them for the site. No key: writes nothing new and says so.
 * The key is read from the environment only and never printed.
 */
import * as fs from 'fs';
import * as path from 'path';
import { getChatProvider, getChatProviderConfig, OpenAICompatibleProvider } from '../src/chat/provider';
import { refreshExplanations, type ExplainFile, type ExplainToken } from '../src/chat/explain';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const radarFile = path.resolve(arg('--radar', 'snapshot/radar.json'));
  const stateFile = path.join(path.resolve(arg('--stateDir', 'state')), 'explain', 'latest.json');
  const out = path.resolve(arg('--out', 'snapshot/explain.json'));
  const prev = readJson<ExplainFile>(stateFile);
  const write = (body: ExplainFile) => {
    for (const f of [stateFile, out]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(body) + '\n');
    }
  };
  const provider = getChatProvider();
  if (!provider) {
    console.log('explain: no CHAT_API_KEY — no AI explanations this run');
    if (prev) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify(prev) + '\n');
    }
    return 0;
  }
  const radar = readJson<{ tokens?: ExplainToken[] }>(radarFile);
  if (!radar?.tokens?.length) {
    console.log('explain: no radar snapshot — skipped');
    return 0;
  }
  let body = await refreshExplanations(provider, radar.tokens, prev, { nowMs: Date.now(), spacingMs: 4500 });
  // A 400/404 on the first call usually means the model name is not served
  // to this key: try the fallback names once (CHAT_FALLBACK_MODELS, comma list).
  const cfg = getChatProviderConfig();
  if (cfg && /^stopped early: http 40[034]\b/.test(body.note ?? '')) {
    const fallbacks = (process.env.CHAT_FALLBACK_MODELS || 'gemini-flash-lite-latest,gemini-2.5-flash-lite,gemini-2.5-flash')
      .split(',').map((m) => m.trim()).filter((m) => m && m !== cfg.model);
    for (const model of fallbacks) {
      console.log(`explain: ${cfg.model} answered ${body.note?.replace('stopped early: ', '')}; trying ${model}`);
      body = await refreshExplanations(new OpenAICompatibleProvider({ ...cfg, model }), radar.tokens, prev, { nowMs: Date.now(), spacingMs: 4500, maxNew: 4 });
      if (!/^stopped early: http 40[034]\b/.test(body.note ?? '')) break;
    }
  }
  write(body);
  console.log(`explain: ${Object.keys(body.tokens).length} explanations (${provider.model})${body.note ? `, ${body.note}` : ''}`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => {
      process.exitCode = c;
    },
    (e) => {
      console.log(`explain: failed (${e instanceof Error ? e.name : 'error'})`);
      process.exitCode = 0;
    },
  );
}

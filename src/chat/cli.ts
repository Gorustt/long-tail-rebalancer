/**
 * AI Chat CLI — ask the Guardian a question from the command line.
 *
 *   node dist/src/chat/cli.js [--stateDir <dir>] [--policy <path>] <question...>
 *
 * stateDir defaults to `state`. The policy path defaults to
 * `POLICY_PATH` or `config/policy.json` (same as the agent).
 *
 * When CHAT_API_KEY (plus optional CHAT_API_BASE_URL / CHAT_MODEL) is
 * set, the question is answered by the configured LLM provider from
 * grounded Guardian context. Otherwise — or when the provider fails —
 * the deterministic rule-based responder answers. The last line always
 * says which engine answered.
 *
 * Read-only: this CLI never signs, sends, approves, or executes
 * anything.
 */
import * as path from 'path';
import { answerQuestion, type ChatTools } from './engine';
import { ChatLimits } from './limits';
import { callTool, toolDefinitions, TOOL_REGISTRY, type ToolContext } from '../server/tools';
import { callRadarTool, radarToolDefinitions, type RadarToolContext } from './radar-tools';
import { buildClient } from '../intelligence/cli';
import type { CoinGeckoClient } from '../intelligence/coingecko';

function usage(): void {
  console.error('Usage: node dist/src/chat/cli.js [--stateDir <dir>] [--policy <path>] <question...>');
  console.error('  Env (LLM provider, optional): CHAT_API_KEY, CHAT_API_BASE_URL, CHAT_MODEL, CHAT_TIMEOUT_MS');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let stateDir = 'state';
  let policyPath: string | undefined;
  const questionParts: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--stateDir' && i + 1 < argv.length) {
      stateDir = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--policy' && i + 1 < argv.length) {
      policyPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      usage();
      return;
    } else {
      questionParts.push(argv[i]);
    }
  }
  const question = questionParts.join(' ').trim();
  if (question.length === 0) {
    usage();
    process.exitCode = 1;
    return;
  }
  // The CLI enforces the daily chat limit (Stage D3) via a default
  // ChatLimits counter at state/chat-limits.json.
  // P2A: the LLM may call the 10 read-only registry tools through
  // the engine's tool loop (local files only — no network, no
  // wallet). The analysis dir mirrors the server layout.
  // P3: the 4 radar tools join them, so the model can explain a
  // token from the radar's own data. The live CoinGecko fallback
  // is best-effort: without credentials it is null and the tool
  // reports UNAVAILABLE.
  const toolCtx: ToolContext = {
    analysisConfigPath: 'config/analysis.json',
    analysisDir: path.join(stateDir, 'analysis'),
    policyPath: policyPath ?? process.env.POLICY_PATH ?? 'config/policy.json',
    stateDir,
  };
  let liveClient: CoinGeckoClient | null = null;
  try {
    liveClient = buildClient();
  } catch {
    liveClient = null;
  }
  const radarCtx: RadarToolContext = {
    liveClient,
    radarConfigPath: 'config/radar.json',
    stateDir,
  };
  const tools: ChatTools = {
    definitions: [...toolDefinitions(), ...radarToolDefinitions()],
    call: async (name, input) => {
      if ((TOOL_REGISTRY as Record<string, unknown>)[name] !== undefined) return callTool(name, input, toolCtx);
      return callRadarTool(name, input, radarCtx);
    },
  };
  const result = await answerQuestion(question, stateDir, {
    chatLimits: new ChatLimits(),
    policyPath,
    tools,
  });
  console.log(result.answer);
  console.log(
    `\n[engine: ${result.engine}${result.model ? ` (${result.model})` : ''}${result.toolsUsed !== undefined && result.toolsUsed.length > 0 ? ` — tools: ${result.toolsUsed.join(', ')}` : ''}${result.decisionCard !== undefined ? ` — decision: ${result.decisionCard.verdict}${result.decisionCard.devnetHash ? ` (${result.decisionCard.devnetHash})` : ' (P4)'}` : ''}${result.note ? ` — ${result.note}` : ''}]`,
  );
}

main().catch((e) => {
  console.error(`chat failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});

/**
 * Pre-register the Real Volume (rv1), Scoreboard (sb1), Discovery
 * (dsc-v1) and radar p4 (p4-v1, then p4-v2; test mode) rules on
 * Solana DEVNET before their results are read: one memo each,
 * "guardian-real-volume-rules|<version>:<sha256>" and
 * "guardian-scoreboard-rules|<version>:<sha256>". The memo tx and its
 * time go to state/scoreboard/rules-lock.json; a version whose hash is
 * already there is not sent again. The Scoreboard splits its numbers
 * at that time ("before lock" vs "live").
 *
 *   SOLANA_RPC_URL=<devnet RPC> DEVNET_KEYPAIR_PATH=<file outside the repo> \
 *     node dist/src/scoreboard/rules-lock.js [--stateDir state]
 *
 * Exits 0 without sending when no devnet keypair is configured.
 */
import { SM_CONFIG_PATH, loadSmConfig } from '../smartmoney/sm1';
import { SNIPERS_CONFIG_PATH, SNIPERS_SN1_PATH, SNIPERS_SN2_PATH, loadSnipersConfig } from '../portfolio/snipers-log';
import * as fs from 'fs';
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { loadDevnetKeypair, sendMemo } from '../decision/memo';
import { loadRealVolumeConfig } from '../intelligence/real-volume';
import { loadScoreboardConfig, SCOREBOARD_CONFIG_PATH } from './scoreboard';
import { loadDiscoveryConfig } from '../intelligence/discovery-v2';
import { loadP4Config, P4_CONFIG_PATH } from '../intelligence/radar-p4';
import { loadStrategyConfig, STRATEGY_CONFIG_PATH } from '../strategy/wait-rule';
import { HOLDINGS_CONFIG_PATH, loadHoldingsConfig } from '../holdings/status';
import { EXIT_CHECK_CONFIG_PATH, loadExitCheckConfig } from '../intelligence/exit-check';
import { PORTFOLIO_CONFIG_PATH, loadPortfolioConfig } from '../portfolio/paper';
import { INVESTIGATOR_CONFIG_PATH, loadInvestigatorConfig } from '../agent/investigator';
import { DEPLOYER_CONFIG_PATH, loadDeployerConfig } from '../intelligence/deployers';
import { TOKEN2022_CONFIG_PATH, loadToken2022Config } from '../intelligence/token2022';
import { GUARD_CONFIG_PATH, loadGuardConfig } from '../intelligence/entry-guard';
import { BOOKS_CONFIG_PATH, loadBooksConfig } from '../portfolio/strategy-books';
import { BOOK_S_CONFIG_PATH, BOOK_S_PREV_CONFIG_PATH, loadBookSConfig } from '../portfolio/scout-book';
import { REPORT_RULES_PATH, loadReportRules } from '../report/data-check';
import { PRICE_GUARD_PATH, loadPriceGuardConfig } from '../portfolio/price-guard';
import { FILL_RULE_PATH, loadFillRule } from '../portfolio/fill-rule';
import { RUG_ALARM_PATH, loadRugAlarmConfig } from '../portfolio/rug-alarm';
import { SCOUT_CONFIG_PATH, SCOUT_PREV_CONFIG_PATH, loadScoutConfig } from '../scout/scout';
import { RULE_CHANGES_CONFIG_PATH, readRuleChangeDecisions, writeRuleChanges } from './rule-changes';

export interface LockEntry {
  version: string;
  hash: string;
  memo: string;
  tx: string;
  at: string;
}

export type RulesLock = Record<string, LockEntry>;

export function rulesLockPath(stateDir: string): string {
  return path.join(stateDir, 'scoreboard', 'rules-lock.json');
}

export function readRulesLock(stateDir: string): RulesLock {
  try {
    return JSON.parse(fs.readFileSync(rulesLockPath(stateDir), 'utf8')) as RulesLock;
  } catch {
    return {};
  }
}

export function memoFor(kind: 'real-volume' | 'scoreboard' | 'discovery' | 'radar' | 'strategy' | 'holdings' | 'exit-check' | 'portfolio' | 'investigator' | 'token2022' | 'deployer' | 'guard' | 'books' | 'scout' | 'book-s' | 'report' | 'price-guard' | 'fill' | 'rug-alarm' | 'smart-money' | 'snipers', version: string, hash: string): string {
  return `guardian-${kind}-rules|${version}:${hash}`;
}

/** Lock time of a version, only when the recorded hash is the current one. */
export function lockedAt(lock: RulesLock, version: string, hash: string): string | null {
  const e = lock[version];
  return e && e.hash === hash ? e.at : null;
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const i = argv.indexOf('--stateDir');
  const stateDir = path.resolve(i >= 0 ? argv[i + 1] : 'state');
  const rpc = process.env.SOLANA_RPC_URL;
  if (!rpc || !/devnet/.test(rpc)) {
    console.error('rules lock: SOLANA_RPC_URL must be a devnet RPC');
    return 2;
  }
  const rv = loadRealVolumeConfig(path.join(process.cwd(), 'config', 'real-volume.json'));
  const sb = loadScoreboardConfig(path.join(process.cwd(), SCOREBOARD_CONFIG_PATH));
  // Discovery dsc-v1 and radar p4 (test mode, 2026-12-05; p4-v1, then
  // p4-v2): the p4 lane writes no flag until its exact config hash is
  // recorded here. A new version gets its own memo; old memos stay.
  const dsc = loadDiscoveryConfig(path.join(process.cwd(), 'config', 'discovery.json'));
  const p4 = loadP4Config(path.join(process.cwd(), P4_CONFIG_PATH));
  // Strategy s1-v2 (2026-12-05): no verdict is recorded and no result is
  // computed until its exact config hash is recorded here.
  const st = loadStrategyConfig(path.join(process.cwd(), STRATEGY_CONFIG_PATH));
  // Holdings status h1-v1 (2026-12-05): no status is recorded and no
  // result is computed until its exact config hash is recorded here.
  const hd = loadHoldingsConfig(path.join(process.cwd(), HOLDINGS_CONFIG_PATH));
  // Exit check xc1 (2026-12-05): no sell-test result is recorded until its
  // exact config hash is recorded here.
  const xc = loadExitCheckConfig(path.join(process.cwd(), EXIT_CHECK_CONFIG_PATH));
  // Practice portfolio (pf1 2026-12-05, pf3 2026-12-06 with the half sale
  // and trailing stop): no paper trade under a version until its exact
  // config hash is recorded here.
  const pf = loadPortfolioConfig(path.join(process.cwd(), PORTFOLIO_CONFIG_PATH));
  // AI investigator inv2 (2026-12-05, adds bundle_check): no investigation runs until its exact
  // config hash is recorded here.
  const inv = loadInvestigatorConfig(path.join(process.cwd(), INVESTIGATOR_CONFIG_PATH));
  // Token-2022 trap scan t22-v1 (2026-12-05): no trap is applied until its
  // exact config hash is recorded here.
  const t22 = loadToken2022Config(path.join(process.cwd(), TOKEN2022_CONFIG_PATH));
  // Deployer book dv1 (2026-12-05): no creator danger is applied until its
  // exact config hash is recorded here.
  const dv = loadDeployerConfig(path.join(process.cwd(), DEPLOYER_CONFIG_PATH));
  // Entry guard g1-v1 (2026-12-06): nothing is applied until its exact
  // config hash is recorded here.
  const g1 = loadGuardConfig(path.join(process.cwd(), GUARD_CONFIG_PATH));
  // Strategy books bk1 (2026-12-06): no paper trade in books A, B, C or the
  // two controls until its exact config hash is recorded here.
  const bk = loadBooksConfig(path.join(process.cwd(), BOOKS_CONFIG_PATH));
  // Scout sc1 and book S bk2 (2026-12-06): no signal is logged and no paper
  // trade is made in book S until each exact config hash is recorded here.
  const sc = loadScoutConfig(path.join(process.cwd(), SCOUT_PREV_CONFIG_PATH));
  // Scout sc2 (2026-12-06, owner approved): real deployer check and top 10 exclusions.
  const sc2 = loadScoutConfig(path.join(process.cwd(), SCOUT_CONFIG_PATH));
  // Book S: bk2 (first version) and bk2.1 (owner approved 6 Dec 13:59 UTC); book S uses bk2.1 once it is locked.
  const bs = loadBookSConfig(path.join(process.cwd(), BOOK_S_PREV_CONFIG_PATH));
  const bs21 = loadBookSConfig(path.join(process.cwd(), BOOK_S_CONFIG_PATH));
  // Report data checks rp1 (2026-12-06): no closed trade is left out of a
  // book report until this exact config hash is recorded here.
  const rp = loadReportRules(path.join(process.cwd(), REPORT_RULES_PATH));
  // Price jump guard pg1 (2026-12-06): no read is held in any book until this
  // exact config hash is recorded here.
  const pg = loadPriceGuardConfig(path.join(process.cwd(), PRICE_GUARD_PATH));
  // Fill rule fl1 (2026-12-06): no buy is skipped as can't fill and no earlier
  // trade is left out of a report until this exact config hash is recorded here.
  const fl = loadFillRule(path.join(process.cwd(), FILL_RULE_PATH));
  // Rug alarm ra1 (2026-12-06, owner approved): no book sells on an alarm until this is locked.
  const ra = loadRugAlarmConfig(path.join(process.cwd(), RUG_ALARM_PATH));
  // Smart Money sm1 (2026-12-06, owner approved 15:12 UTC): signal only; nothing is read or logged until this is locked.
  const sm = loadSmConfig(path.join(process.cwd(), SM_CONFIG_PATH));
  // Snipers log sn1 (2026-12-06, owner decision 15:57 UTC): a measurement only; nothing is read or logged until this is locked.
  const sn = loadSnipersConfig(path.join(process.cwd(), SNIPERS_SN1_PATH));
  // Snipers log sn2 (2026-12-06, owner approved 16:52 UTC): launch pool reading, bought and still held %; only buys after this lock.
  const sn2 = loadSnipersConfig(path.join(process.cwd(), SNIPERS_SN2_PATH));
  // Snipers log sn2.1 (2026-12-06, owner chose net per wallet 17:29 UTC): bought at launch % net per wallet.
  const sn21 = loadSnipersConfig(path.join(process.cwd(), SNIPERS_CONFIG_PATH));
  const wanted = [
    { version: rv.config.version, hash: rv.hash, memo: memoFor('real-volume', rv.config.version, rv.hash) },
    { version: sb.config.version, hash: sb.hash, memo: memoFor('scoreboard', sb.config.version, sb.hash) },
    { version: dsc.cfg.version, hash: dsc.sha256, memo: memoFor('discovery', dsc.cfg.version, dsc.sha256) },
    { version: p4.cfg.version, hash: p4.sha256, memo: memoFor('radar', p4.cfg.version, p4.sha256) },
    { version: st.cfg.version, hash: st.sha256, memo: memoFor('strategy', st.cfg.version, st.sha256) },
    { version: hd.cfg.version, hash: hd.sha256, memo: memoFor('holdings', hd.cfg.version, hd.sha256) },
    { version: xc.cfg.version, hash: xc.sha256, memo: memoFor('exit-check', xc.cfg.version, xc.sha256) },
    { version: pf.cfg.version, hash: pf.sha256, memo: memoFor('portfolio', pf.cfg.version, pf.sha256) },
    { version: inv.cfg.version, hash: inv.sha256, memo: memoFor('investigator', inv.cfg.version, inv.sha256) },
    { version: t22.cfg.version, hash: t22.sha256, memo: memoFor('token2022', t22.cfg.version, t22.sha256) },
    { version: dv.cfg.version, hash: dv.sha256, memo: memoFor('deployer', dv.cfg.version, dv.sha256) },
    { version: g1.cfg.version, hash: g1.sha256, memo: memoFor('guard', g1.cfg.version, g1.sha256) },
    { version: bk.cfg.version, hash: bk.sha256, memo: memoFor('books', bk.cfg.version, bk.sha256) },
    { version: sc.cfg.version, hash: sc.sha256, memo: memoFor('scout', sc.cfg.version, sc.sha256) },
    { version: sc2.cfg.version, hash: sc2.sha256, memo: memoFor('scout', sc2.cfg.version, sc2.sha256) },
    { version: bs.cfg.version, hash: bs.sha256, memo: memoFor('book-s', bs.cfg.version, bs.sha256) },
    { version: bs21.cfg.version, hash: bs21.sha256, memo: memoFor('book-s', bs21.cfg.version, bs21.sha256) },
    { version: rp.cfg.version, hash: rp.sha256, memo: memoFor('report', rp.cfg.version, rp.sha256) },
    { version: pg.cfg.version, hash: pg.sha256, memo: memoFor('price-guard', pg.cfg.version, pg.sha256) },
    { version: fl.cfg.version, hash: fl.sha256, memo: memoFor('fill', fl.cfg.version, fl.sha256) },
    { version: ra.cfg.version, hash: ra.sha256, memo: memoFor('rug-alarm', ra.cfg.version, ra.sha256) },
    { version: sm.cfg.version, hash: sm.sha256, memo: memoFor('smart-money', sm.cfg.version, sm.sha256) },
    { version: sn.cfg.version, hash: sn.sha256, memo: memoFor('snipers', sn.cfg.version, sn.sha256) },
    { version: sn2.cfg.version, hash: sn2.sha256, memo: memoFor('snipers', sn2.cfg.version, sn2.sha256) },
    { version: sn21.cfg.version, hash: sn21.sha256, memo: memoFor('snipers', sn21.cfg.version, sn21.sha256) },
  ];
  const lock = readRulesLock(stateDir);
  // Rule changes (owner decisions in config/rule-changes.json): a row once the new version is locked.
  const logChanges = () => {
    try {
      const n = writeRuleChanges(stateDir, readRuleChangeDecisions(path.join(process.cwd(), RULE_CHANGES_CONFIG_PATH)), lock);
      if (n) console.log(`rules lock: ${n} rule change row(s) written`);
    } catch (e) {
      console.log(`rules lock: rule change log not written (${e instanceof Error ? e.name : 'error'})`);
    }
  };
  const changed = wanted.filter((w) => lock[w.version] && lock[w.version].hash !== w.hash);
  for (const c of changed) {
    console.error(`rules lock: ${c.version} was anchored with another hash — a rules change must ship as a new version; not sent`);
  }
  const todo = wanted.filter((w) => !lock[w.version]);
  if (todo.length === 0) {
    console.log(`rules lock: nothing to send (${wanted.map((w) => `${w.version} ${lock[w.version]?.tx.slice(0, 8) ?? '-'}…`).join(', ')})`);
    logChanges();
    return changed.length > 0 ? 1 : 0;
  }
  let keypair;
  try {
    keypair = loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd());
  } catch {
    console.log(`rules lock: no devnet keypair — not sent (${todo.map((t) => t.memo).join(' ; ')})`);
    return 0;
  }
  const conn = new Connection(rpc, 'confirmed');
  for (const t of todo) {
    try {
      const tx = await sendMemo(conn, keypair, t.memo);
      lock[t.version] = { ...t, tx, at: new Date().toISOString() };
      console.log(`rules lock: ${t.memo} tx ${tx}`);
    } catch (e) {
      console.log(`rules lock: send failed for ${t.version} (${e instanceof Error ? e.message.slice(0, 80) : 'error'})`);
    }
  }
  fs.mkdirSync(path.dirname(rulesLockPath(stateDir)), { recursive: true });
  fs.writeFileSync(rulesLockPath(stateDir), JSON.stringify(lock, null, 1) + '\n', 'utf8');
  logChanges();
  return 0;
}

if (require.main === module) {
  main().then((c) => {
    process.exitCode = c;
  });
}

#!/usr/bin/env node
/**
 * new-devnet-keypair.js — create a devnet-only keypair for Proof of Decision.
 *
 * Usage:
 *   node scripts/new-devnet-keypair.js [output-path]
 *
 * Default output: ~/.config/long-tail/devnet-keypair.json
 *
 * The keypair is written OUTSIDE the repo (writing inside the repo is
 * refused — the file must never be committed). The script prints ONLY
 * the public key and the path; the secret is never printed, logged, or
 * copied anywhere. It refuses to overwrite an existing file.
 *
 * Fund it at https://faucet.solana.com (paste the public key, claim SOL).
 * Then point the app at it in .env: DEVNET_KEYPAIR_PATH=<output-path>
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Keypair } = require('@solana/web3.js');

function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const arg = process.argv[2];
  const outPath = path.resolve(
    arg || path.join(os.homedir(), '.config', 'long-tail', 'devnet-keypair.json'),
  );
  // Never write inside the repo.
  const rel = path.relative(repoRoot, outPath);
  if (!rel.startsWith('..') && rel !== '' && !path.isAbsolute(rel)) {
    console.error(`Refusing to write inside the repo: ${outPath}`);
    process.exit(1);
  }
  if (fs.existsSync(outPath)) {
    console.error(`Refusing to overwrite existing keypair: ${outPath}`);
    process.exit(1);
  }
  const keypair = Keypair.generate();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  // Solana CLI JSON format: the 64-byte secret key as a JSON array.
  fs.writeFileSync(outPath, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });
  console.log(`Devnet keypair written to ${outPath}`);
  console.log(`Public key: ${keypair.publicKey.toBase58()}`);
  console.log('Fund it at https://faucet.solana.com (paste the public key above).');
  console.log(`Then set in .env: DEVNET_KEYPAIR_PATH=${outPath}`);
}

main();

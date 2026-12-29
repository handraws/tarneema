// Staging config override: *.pages.dev hostnames must use the staging
// Supabase project + show a STAGING marker; production
// (handraws.github.io) and every other hostname must be unchanged.
// Run: node --test tests/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STAGING_SUPABASE, isStagingHostname, resolveConfig,
  accountsEnabled, createAccountClient,
} from '../js/account.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const prodConfig = JSON.parse(read('config.json'));

test('staging constants are the staging project, not production', () => {
  assert.equal(STAGING_SUPABASE.supabaseUrl, 'https://jpakrrkzpmervlbjnftb.supabase.co');
  assert.equal(
    STAGING_SUPABASE.supabaseAnonKey,
    'sb_publishable_4mA1S2ImdHCIZ6H5ymt98Q_rqEmBUu2',
  );
  assert.notEqual(STAGING_SUPABASE.supabaseUrl, prodConfig.supabaseUrl);
  assert.notEqual(STAGING_SUPABASE.supabaseAnonKey, prodConfig.supabaseAnonKey);
});

test('isStagingHostname: only *.pages.dev matches', () => {
  for (const host of [
    'tarneema.pages.dev',
    'abc123.tarneema.pages.dev', // Cloudflare preview deployment
    'TARNEEMA.PAGES.DEV', // hostnames are case-insensitive
    'tarneema.pages.dev.', // trailing-dot FQDN form
  ]) {
    assert.equal(isStagingHostname(host), true, host);
  }
  for (const host of [
    'handraws.github.io', // production
    'pages.dev', // bare domain, no subdomain
    'evilpages.dev', // lookalike suffix without the dot
    'tarneema.pages.dev.evil.com', // staging name as a subdomain label
    'tarneema.app',
    'localhost',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isStagingHostname(host), false, String(host));
  }
});

test('resolveConfig: production hostnames return config untouched', () => {
  for (const host of ['handraws.github.io', 'localhost', '127.0.0.1']) {
    assert.equal(resolveConfig(prodConfig, host), prodConfig, host);
  }
  assert.equal(resolveConfig(null, 'handraws.github.io'), null);
  assert.equal(prodConfig.environment, undefined);
});

test('resolveConfig: unknown hostnames fail closed, never production', () => {
  for (const host of ['tarneema.app', '', 'staging.example.com', null]) {
    const resolved = resolveConfig(prodConfig, host);
    assert.equal(resolved.supabaseUrl, '', String(host));
    assert.equal(resolved.supabaseAnonKey, '', String(host));
    assert.equal(accountsEnabled(resolved), false, String(host));
  }
});

test('resolveConfig: staging hostname swaps Supabase, keeps the rest', () => {
  const before = { ...prodConfig };
  const resolved = resolveConfig(prodConfig, 'tarneema.pages.dev');
  assert.equal(resolved.supabaseUrl, STAGING_SUPABASE.supabaseUrl);
  assert.equal(resolved.supabaseAnonKey, STAGING_SUPABASE.supabaseAnonKey);
  assert.equal(resolved.environment, 'staging');
  assert.equal(resolved.owner, prodConfig.owner);
  assert.equal(resolved.repo, prodConfig.repo);
  assert.equal(resolved.path, prodConfig.path);
  assert.equal(accountsEnabled(resolved), true);
  // Input not mutated: the fetched production config stays as-is.
  assert.deepEqual(prodConfig, before);
});

test('resolveConfig: staging works even if config.json failed to load', () => {
  for (const empty of [null, undefined, {}]) {
    const resolved = resolveConfig(empty, 'abc123.tarneema.pages.dev');
    assert.equal(resolved.supabaseUrl, STAGING_SUPABASE.supabaseUrl);
    assert.equal(accountsEnabled(resolved), true);
  }
});

test('account client actually calls the resolved project host', async () => {
  const storage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  for (const [host, expectedBase] of [
    ['tarneema.pages.dev', STAGING_SUPABASE.supabaseUrl],
    ['handraws.github.io', prodConfig.supabaseUrl],
  ]) {
    const urls = [];
    const client = createAccountClient(resolveConfig(prodConfig, host), {
      fetchFn: async (url) => {
        urls.push(url);
        return { ok: true, json: async () => ({}) };
      },
      storage,
      locationLike: { origin: `https://${host}`, pathname: '/', search: '', hash: '#/' },
    });
    assert.equal(client.enabled, true, host);
    const res = await client.sendEmailCode('band@example.com');
    assert.equal(res.ok, true, host);
    assert.equal(urls.length, 1, host);
    assert.ok(urls[0].startsWith(`${expectedBase}/auth/v1/otp`), `${host}: ${urls[0]}`);
  }
});

test('wiring: app resolves config by hostname and renders STAGING badge', () => {
  const app = read('js/app.js');
  assert.match(app, /resolveConfig\(config, location\.hostname\)/);
  assert.match(app, /isStagingHostname\(location\.hostname\)/);
  assert.match(app, /class: 'staging-badge'/);
  assert.match(app, /'STAGING'/);
  assert.match(read('css/app.css'), /\.staging-badge\s*\{/);
  // config.json itself still carries production only — the override is
  // runtime hostname logic, not a second committed config.
  assert.equal(prodConfig.supabaseUrl, 'https://fpicqkwaqrnwgzsqtuhg.supabase.co');
  assert.doesNotMatch(read('config.json'), /jpakrrkzpmervlbjnftb/);
});

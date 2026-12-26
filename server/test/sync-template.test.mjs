import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TARGET, ASKPASS, assertTemplate, assertLocked, waitForRuntime } from '../../scripts/sync-template.mjs';

const response = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => value });
const ready = (sha = 'new') => ({ id: TARGET, private: false, runtime: { stage: 'RUNNING', sha } });
const app = { spaceId: TARGET, locked: true };
function endpoints(hub, { info = app, protectedStatus = 403 } = {}) {
  return async (url) => url.startsWith('https://huggingface.co/api/') ? response(hub())
    : url.endsWith('/health') ? response({ ok: true })
    : url.endsWith('/info') ? response(info) : response({}, protectedStatus);
}

test('requires the existing public template, and fails closed on an exposed privileged API', () => {
  assertTemplate(ready());
  for (const value of [{ id: TARGET, private: true }, { id: 'another/template', private: false }, {}]) {
    assert.throws(() => assertTemplate(value));
  }
  assertLocked(app, 403);
  assert.throws(() => assertLocked({ ...app, locked: false }, 200));
  assert.throws(() => assertLocked(app, 200));
  assert.throws(() => assertLocked({ ...app, spaceId: 'another/template' }, 403));
});

test('does not accept the retiring RUNNING container; waits for the published sha', async () => {
  let calls = 0, pauses = 0;
  const result = await waitForRuntime('new', { attempts: 3, pause: async () => pauses++,
    get: endpoints(() => ready(++calls === 1 ? 'old' : 'new')) });
  assert.equal(calls, 2); assert.equal(pauses, 1); assert.equal(result.sha, 'new');
});

test('retries transient Hub failures and rejects failed or unsafe releases', async () => {
  let calls = 0;
  const healthy = endpoints(() => ready());
  assert.equal((await waitForRuntime('new', { attempts: 2, pause: async () => {},
    get: async url => ++calls === 1 ? response({}, 503) : healthy(url) })).locked, true);
  await assert.rejects(waitForRuntime('new', { attempts: 1,
    get: endpoints(() => ({ ...ready(), runtime: { sha: 'new', stage: 'BUILD_ERROR' } })) }), /failed/);
  await assert.rejects(waitForRuntime('new', { attempts: 1,
    get: endpoints(() => ready(), { info: { ...app, locked: false }, protectedStatus: 200 }) }), /safety/);
  await assert.rejects(waitForRuntime('new', { attempts: 1, get: endpoints(() => ready('old')) }), /did not become healthy/);
});

test('credential helper gives the deploy secret only to the exact HF HTTPS host', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'askpass-test-'));
  try {
    const file = path.join(dir, 'askpass.cjs'); await writeFile(file, ASKPASS);
    const env = { ...process.env, HF_TEMPLATE_DEPLOY_TOKEN: 'test-secret' };
    const ask = prompt => execFileSync(process.execPath, [file, prompt], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
    assert.equal(ask("Username for 'https://huggingface.co': "), 'hf_user');
    assert.equal(ask("Password for 'https://hf_user@huggingface.co': "), 'test-secret');
    for (const host of ['https://github.com', 'https://huggingface.co.evil.test', 'http://huggingface.co', 'https://huggingface.co@evil.test']) {
      assert.throws(() => ask(`Password for '${host}': `));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('CLI refuses to publish without credentials or from a non-main workflow', () => {
  const script = path.resolve(import.meta.dirname, '../../scripts/sync-template.mjs');
  const run = env => {
    try { execFileSync(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return e.stderr.toString(); }
    assert.fail('publishing should be refused');
  };
  assert.match(run({ HF_TEMPLATE_DEPLOY_TOKEN: '' }), /Missing HF_TEMPLATE_DEPLOY_TOKEN/);
  assert.match(run({ HF_TEMPLATE_DEPLOY_TOKEN: 'fake', GITHUB_REF: 'refs/heads/feature', GITHUB_REPOSITORY: 'huggingface/agent-manager' }), /restricted/);
});

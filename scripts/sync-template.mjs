// CI-only publisher for the public template. Space settings and secrets are never changed.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployUpstreamTree } from '../server/src/update-deploy.js';

export const TARGET = 'huggingface/agent-manager-template';
const SOURCE = 'https://github.com/huggingface/agent-manager.git';
const APP = 'https://huggingface-agent-manager-template.hf.space';
const run = promisify(execFile);

export const ASKPASS = `#!/usr/bin/env node
const match = /^(Username|Password) for '([^']+)'/.exec(process.argv[2] || '');
if (!match) process.exit(1);
let url; try { url = new URL(match[2]); } catch { process.exit(1); }
if (url.protocol !== 'https:' || url.hostname !== 'huggingface.co' || url.port) process.exit(1);
console.log(match[1] === 'Username' ? 'hf_user' : process.env.HF_TEMPLATE_DEPLOY_TOKEN);
`;

export function assertTemplate(info) {
  if (info?.id !== TARGET || info.private !== false) {
    throw new Error(`Expected existing public Space ${TARGET}; refusing to publish.`);
  }
}

export function assertLocked(info, protectedStatus) {
  if (info?.spaceId !== TARGET || info.locked !== true || protectedStatus !== 403) {
    throw new Error('Template installation-page safety check failed.');
  }
}

async function request(url) {
  // All endpoints are public. The deploy credential is used only by HF git.
  return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), cache: 'no-store' });
}

export async function waitForRuntime(sha, { get = request, pause = (ms) => new Promise(r => setTimeout(r, ms)), attempts = 60 } = {}) {
  let last = 'not observed';
  for (let n = 0; n < attempts; n++) {
    let info;
    try {
      const response = await get(`https://huggingface.co/api/spaces/${TARGET}`);
      if (!response.ok) throw new Error(`Hub HTTP ${response.status}`);
      info = await response.json();
    } catch (e) {
      last = e.message;
    }
    if (info) {
      assertTemplate(info);
      const runtime = info.runtime || {};
      last = `${runtime.stage || 'unknown'} at ${runtime.sha || 'unknown'}`;
      if (runtime.sha === sha && ['BUILD_ERROR', 'RUNTIME_ERROR', 'RUNTIME_ERROR_NO_GPU'].includes(runtime.stage)) {
        throw new Error(`Template failed: ${last}`);
      }
      if (runtime.stage === 'RUNNING' && runtime.sha === sha) {
        // HF can briefly route requests to the retiring container, so retry transient failures.
        let appInfo, health, protectedStatus;
        try {
          const [h, i, a] = await Promise.all([
            get(`${APP}/api/health`), get(`${APP}/api/info`), get(`${APP}/api/agents`),
          ]);
          if (!h.ok || !i.ok) throw new Error(`App HTTP ${h.status}/${i.status}`);
          health = await h.json(); appInfo = await i.json(); protectedStatus = a.status;
        } catch (e) { last = e.message; }
        if (appInfo) {
          assertLocked(appInfo, protectedStatus);
          if (health?.ok === true) return { sha, stage: runtime.stage, locked: true };
          last = 'health not ready';
        }
      }
    }
    if (n + 1 < attempts) await pause(30_000);
  }
  throw new Error(`Template did not become healthy within ${attempts} checks: ${last}`);
}

export async function main() {
  const token = process.env.HF_TEMPLATE_DEPLOY_TOKEN;
  if (!token) throw new Error('Missing HF_TEMPLATE_DEPLOY_TOKEN (write access to the template Space only).');
  if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_REPOSITORY !== 'huggingface/agent-manager') {
    throw new Error('Template publishing is restricted to huggingface/agent-manager main.');
  }
  const response = await request(`https://huggingface.co/api/spaces/${TARGET}`);
  if (!response.ok) throw new Error(`Cannot read template: HTTP ${response.status}. Transfer it before enabling this workflow.`);
  assertTemplate(await response.json());
  const temp = await mkdtemp(path.join(tmpdir(), 'am-template-'));
  const askpass = path.join(temp, 'askpass.cjs');
  await writeFile(askpass, ASKPASS);
  await chmod(askpass, 0o700);
  const env = { ...process.env, GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Agent Manager template sync', GIT_AUTHOR_EMAIL: 'agent-manager@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'Agent Manager template sync', GIT_COMMITTER_EMAIL: 'agent-manager@users.noreply.github.com' };
  const git = async (args, cwd) => {
    try { return (await run('git', args, { cwd, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })).stdout; }
    catch (e) { throw new Error(String(e.stderr || e.message).replaceAll(token, '[redacted]')); }
  };
  try {
    const result = await deployUpstreamTree({ sourceUrl: SOURCE, ownUrl: `https://huggingface.co/spaces/${TARGET}`,
      dir: path.join(temp, 'repo'), git });
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail || ''}`);
    const sha = result.upToDate ? result.from : result.commit;
    console.log(JSON.stringify({ upstream: result.to, deployed: sha, unchanged: !!result.upToDate }));
    const runtime = await waitForRuntime(sha);
    console.log(JSON.stringify(runtime));
    return { result, runtime };
  } finally { await rm(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(String(e.message).replaceAll(process.env.HF_TEMPLATE_DEPLOY_TOKEN || '\0', '[redacted]')); process.exitCode = 1; });
}

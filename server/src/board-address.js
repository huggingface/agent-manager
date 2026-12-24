import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';
import { ApiError } from './api-errors.js';

const publicAddress = (address) => ipaddr.parse(address).range() === 'unicast';

// Check the addresses used by the actual TLS connection, not a preliminary
// lookup at add time. A board can change its DNS answers after being saved.
export const boardDispatcher = new Agent({
  connect: {
    lookup(host, options, callback) {
      lookup(host, options, (error, result, family) => {
        if (error) return callback(error);
        const addresses = Array.isArray(result) ? result.map((r) => r.address) : [result];
        if (!addresses.every(publicAddress)) return callback(new Error('A board must have a public address.'));
        callback(null, result, family);
      });
    },
  },
});

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// IP literals bypass DNS. WHATWG URL canonicalizes alternative numeric spellings.
export function boardUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!/^https:\/\/[^/]/i.test(raw) || /[\s\\?#]/.test(raw) || /^https:\/\/[^/]*@/i.test(raw)) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (!publicAddress(host)) return null;
  } else if (!host.includes('.') || !host.split('.').every((part) => label.test(part)) ||
             /\.(localhost|local|internal)$/.test(host)) return null;
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function validSpaceId(value) {
  const parts = value.split('/');
  return parts.length === 2 && parts.every((part) =>
    /^[\w.-]{1,96}$/.test(part) && !/^[.-]|[.-]$|\.\.|--|\.git$/i.test(part));
}

// Only a validated repo id goes to the Hub. Direct board URLs never receive a
// Hub credential, and resolving them makes no network request.
export async function resolveBoard(value, { token, request = fetch } = {}) {
  const input = typeof value === 'string' ? value.trim() : '';
  const url = boardUrl(input);
  let id = input;
  if (url) {
    const u = new URL(url);
    if (!['huggingface.co', 'www.huggingface.co', 'hf.co'].includes(u.hostname)) {
      return { url, suggestedName: u.hostname, spaceId: null, private: false };
    }
    const match = /^https:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\/spaces\/([^/]+\/[^/]+)\/?$/i.exec(input);
    if (!match) throw new ApiError(400, 'invalid-space', 'Use a Space URL like https://huggingface.co/spaces/owner/name.');
    id = match[1];
  }
  if (!validSpaceId(id)) {
    throw new ApiError(400, 'invalid-url', 'Enter a Space (owner/name) or a public HTTPS board URL without credentials.');
  }

  let space;
  try {
    const res = await request(`https://huggingface.co/api/spaces/${id}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if ([401, 403, 404].includes(res.status)) {
      throw new ApiError(404, 'space-not-found', 'Space not found. Check the name and access to private Spaces.');
    }
    if (res.ok) space = await res.json();
  } catch (err) {
    if (err instanceof ApiError) throw err;
  }
  if (!space) throw new ApiError(422, 'hub-unavailable', 'Could not reach the Hugging Face Hub. Please try again.');
  // Never synthesize the subdomain from the repo name. The Hub disambiguates
  // collisions and may preserve an existing Space host across renames.
  const host = space.host ?? (typeof space.subdomain === 'string' ? `https://${space.subdomain}.hf.space` : '');
  const match = typeof host === 'string' && /^https:\/\/([a-z0-9-]+)\.hf\.space\/?$/i.exec(host);
  const spaceId = space.id ?? id;
  if (!match || !label.test(match[1]) || typeof spaceId !== 'string' || spaceId.toLowerCase() !== id.toLowerCase()) {
    throw new ApiError(422, 'invalid-space-host', 'The Hub did not return a valid .hf.space address for this Space.');
  }
  return { url: new URL(host).origin, suggestedName: spaceId.split('/')[1], spaceId, private: space.private === true };
}

import { lookup as resolveHost } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

const local = new BlockList();
const reserved = new BlockList();
const globalV6 = new BlockList();
for (const [octets, prefix] of [
  [[127, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[172, 16, 0, 0], 12],
  [[192, 168, 0, 0], 16],
] as const)
  local.addSubnet(octets.join('.'), prefix);
local.addAddress('::1', 'ipv6');
local.addSubnet('fc00::', 7, 'ipv6');
for (const [octets, prefix] of [
  [[0, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[169, 254, 0, 0], 16],
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 88, 99, 0], 24],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[224, 0, 0, 0], 3],
] as const)
  reserved.addSubnet(octets.join('.'), prefix);
globalV6.addSubnet('2000::', 3, 'ipv6');
reserved.addSubnet('2001::', 23, 'ipv6');
reserved.addSubnet('2001:db8::', 32, 'ipv6');
reserved.addSubnet('2002::', 16, 'ipv6');
reserved.addSubnet('3fff::', 20, 'ipv6');

export function publicAddress(address: string) {
  if (isIP(address) === 4)
    return !local.check(address) && !reserved.check(address);
  return (
    isIP(address) === 6 &&
    globalV6.check(address, 'ipv6') &&
    !reserved.check(address, 'ipv6')
  );
}

export function localEndpoint(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost') return true;
  return isIP(host) === 4
    ? local.check(host)
    : isIP(host) === 6 && local.check(host, 'ipv6');
}

export function allowedProvider(url: URL) {
  return (
    !url.username &&
    !url.password &&
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && localEndpoint(url)))
  );
}

type RequestOptions = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  current?: () => boolean;
};

export async function requestText(
  url: URL,
  provider?: RequestOptions,
  pageSignal?: AbortSignal,
) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (
    provider
      ? !allowedProvider(url)
      : !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        /(^|\.)(localhost|local|internal)\.?$/i.test(host) ||
        (isIP(host) && !publicAddress(host))
  )
    throw new Error('Destination not permitted');
  const timeout = AbortSignal.timeout(provider ? 15000 : 8000);
  const cancellation = provider?.signal ?? pageSignal;
  const signal = cancellation
    ? AbortSignal.any([timeout, cancellation])
    : timeout;
  const limit = provider ? 4 * 1024 * 1024 : 1024 * 1024;
  const secure = url.protocol === 'https:';
  const transport = secure ? httpsRequest : httpRequest;
  const localTarget = provider && localEndpoint(url);
  function permitted(address: string) {
    if (!localTarget) return publicAddress(address);
    if (host === 'localhost')
      return (
        address === '::1' || (isIP(address) === 4 && address.startsWith('127.'))
      );
    return local.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
  }
  if (isIP(host) && !permitted(host))
    throw new Error('Destination not permitted');
  return new Promise<string>((resolve, reject) => {
    const request = transport(
      url,
      {
        agent: false,
        signal,
        method: provider?.method ?? 'GET',
        headers: provider?.headers ?? { accept: 'text/html,text/plain' },
        lookup(hostname, options, callback) {
          resolveHost(hostname, { all: true }, (error, records) => {
            if (
              error ||
              !records.length ||
              !records.every(({ address }) => permitted(address))
            ) {
              callback(new Error('Destination not permitted'), '', 0);
              return;
            }
            if (options.all) callback(null, records);
            else callback(null, records[0]!.address, records[0]!.family);
          });
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (
          status < 200 ||
          status >= 300 ||
          Number(response.headers['content-length']) > limit
        ) {
          response.destroy();
          reject(new Error('Unexpected response'));
          return;
        }
        const parts: Buffer[] = [];
        let total = 0;
        response.on('error', reject);
        response.on('data', (part: Buffer) => {
          total += part.length;
          if (total > limit) response.destroy(new Error('Response too large'));
          else parts.push(part);
        });
        response.on('end', () =>
          resolve(Buffer.concat(parts).toString('utf8')),
        );
      },
    );
    request.on('error', reject);
    request.once('socket', (socket) => {
      socket.once(secure ? 'secureConnect' : 'connect', () => {
        try {
          const peer = socket.remoteAddress;
          if (
            !peer ||
            !permitted(peer) ||
            (provider?.current && !provider.current())
          )
            throw new Error('Request invalidated');
          request.end(provider?.body);
        } catch {
          request.destroy(new Error('Request invalidated'));
        }
      });
    });
  });
}

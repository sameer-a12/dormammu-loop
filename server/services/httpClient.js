import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import { checkAddress } from '../../shared/addressPolicy.js';
import { PermanentNodeError, HttpTimeoutError } from '../../shared/nodeErrors.js';

export const MAX_RESPONSE_BYTES = 256 * 1024;

function blockedError(address, reason) {
  return new PermanentNodeError(`blocked address ${address}: ${reason}`);
}

function tooLargeError() {
  return new PermanentNodeError(`response body too large (max ${MAX_RESPONSE_BYTES} bytes)`);
}

export function createCheckedLookup({ allowLoopback = false, dnsLookup = dns.lookup } = {}) {
  return function checkedLookup(hostname, options, callback) {
    dnsLookup(hostname, { all: true, family: options?.family ?? 0 }, (err, addresses) => {
      if (err) return callback(err);
      if (addresses.length === 0) return callback(new Error(`no address found for ${hostname}`));
      for (const { address } of addresses) {
        const reason = checkAddress(address, { allowLoopback });
        if (reason) return callback(blockedError(address, reason));
      }
      if (options?.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

export function createHttpClient({ allowLocalHttp = false, dnsLookup = dns.lookup } = {}) {
  const lookup = createCheckedLookup({ allowLoopback: allowLocalHttp, dnsLookup });

  async function request({ method, url, headers = {}, body, timeoutMs, signal }) {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new PermanentNodeError(`only http and https URLs are allowed (got ${target.protocol})`);
    }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) {
      const reason = checkAddress(host, { allowLoopback: allowLocalHttp });
      if (reason) throw blockedError(host, reason);
    }

    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const sentHeaders = body === undefined ? headers : { ...headers, 'content-length': Buffer.byteLength(body) };
    const transport = target.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      function fail(err) {
        if (signal?.aborted) reject(signal.reason ?? err);
        else if (timeout.aborted) reject(new HttpTimeoutError(timeoutMs));
        else reject(err);
      }

      const req = transport.request(
        target,
        { method, headers: sentHeaders, agent: false, lookup, signal: combined },
        (res) => {
          if (Number(res.headers['content-length']) > MAX_RESPONSE_BYTES) {
            reject(tooLargeError());
            req.destroy();
            return;
          }
          const chunks = [];
          let size = 0;
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              reject(tooLargeError());
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              contentType: res.headers['content-type'] ?? null,
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', fail);
          res.on('close', () => {
            if (!res.complete) fail(new Error('the response ended early'));
          });
        },
      );
      req.on('error', fail);
      req.end(body);
    });
  }

  return Object.freeze({ request });
}

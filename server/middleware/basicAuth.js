import { UnauthorizedError } from '../errors.js';
import { secretMatches } from '../services/webhookService.js';

export const BASIC_AUTH_REALM = 'Basic realm="Dormammu Loop", charset="UTF-8"';

function readLogin(header) {
  const match = /^Basic\s+(\S+)$/i.exec(header ?? '');
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon === -1) return null;
  return { user: decoded.slice(0, colon), pass: decoded.slice(colon + 1) };
}

export function createBasicAuth({ user, pass }) {
  if (typeof user !== 'string' || typeof pass !== 'string' || !user || !pass) {
    throw new TypeError('createBasicAuth needs a user and a password');
  }
  return function basicAuth(req, res, next) {
    const login = readLogin(req.headers.authorization);
    const userOk = secretMatches(login?.user, user);
    const passOk = secretMatches(login?.pass, pass);
    if (userOk && passOk) return next();
    res.set('WWW-Authenticate', BASIC_AUTH_REALM);
    return next(new UnauthorizedError('login required'));
  };
}

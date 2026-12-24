import { createServer } from 'node:http';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, link, unlink, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.AUTH_DATA_DIR || '/data';
const rpID = process.env.PASSKEY_RP_ID || 'localhost';
const expectedOrigin = process.env.PASSKEY_ORIGIN || 'http://localhost:8080';
const isSecure = expectedOrigin.startsWith('https://');
const originURL = new URL(expectedOrigin);
if (originURL.origin !== expectedOrigin || (!isSecure && originURL.hostname !== 'localhost')) {
  throw new Error('PASSKEY_ORIGIN muss eine exakte HTTPS-Origin oder eine localhost-Origin sein.');
}
if (originURL.hostname !== rpID && !originURL.hostname.endsWith(`.${rpID}`)) {
  throw new Error('PASSKEY_RP_ID muss zur konfigurierten Origin passen.');
}
const credentialFile = path.join(dataDir, 'credential.json');
const secretFile = path.join(dataDir, 'session-secret');
const sessionName = 'influence_session';
const ceremonyName = 'influence_ceremony';
const challengeLifetime = 5 * 60 * 1000;
const sessionLifetime = 12 * 60 * 60 * 1000;
const ceremonies = new Map();

await mkdir(dataDir, { recursive: true, mode: 0o700 });
let sessionSecret;
try {
  sessionSecret = await readFile(secretFile);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  sessionSecret = randomBytes(32);
  await writeFile(secretFile, sessionSecret, { mode: 0o600, flag: 'wx' }).catch(async (writeError) => {
    if (writeError.code !== 'EEXIST') throw writeError;
    sessionSecret = await readFile(secretFile);
  });
}

function cookieOptions(maxAge) {
  return `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isSecure ? '; Secure' : ''}`;
}

function cookieValue(request, name) {
  const prefix = `${name}=`;
  return (request.headers.cookie || '').split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
}

function signed(value) {
  const body = Buffer.from(JSON.stringify(value)).toString('base64url');
  const signature = createHmac('sha256', sessionSecret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function unsign(value) {
  if (!value) return null;
  const [body, signature] = value.split('.');
  if (!body || !signature) return null;
  const expected = createHmac('sha256', sessionSecret).update(body).digest();
  let received;
  try { received = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return data.exp > Date.now() ? data : null;
  } catch { return null; }
}

function safeNextPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || value.includes('\r') || value.includes('\n') || value.includes('\0')) return '/';
  return value;
}

function loginRedirectPath(request, url) {
  const next = safeNextPath(url.searchParams.get('next') ?? request.headers['x-forwarded-uri'] ?? '/');
  return `/auth/login?next=${encodeURIComponent(next)}`;
}

async function getCredential() {
  try { return JSON.parse(await readFile(credentialFile, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(value));
}

function redirect(response, location) {
  response.writeHead(302, { location, 'cache-control': 'no-store' });
  response.end();
}

async function readJson(request) {
  let body = '';
  let bodySize = 0;
  for await (const chunk of request) {
    body += chunk;
    bodySize += chunk.length;
    if (bodySize > 64 * 1024) throw Object.assign(new Error('Anfrage zu groß.'), { status: 413 });
  }
  try { return JSON.parse(body || '{}'); }
  catch { throw Object.assign(new Error('Ungültige Anfrage.'), { status: 400 }); }
}

function ceremony(request) {
  const id = cookieValue(request, ceremonyName);
  const record = id && ceremonies.get(id);
  if (!id || !record || record.expires < Date.now()) {
    if (id) ceremonies.delete(id);
    throw Object.assign(new Error('Die Anmeldung ist abgelaufen. Bitte erneut versuchen.'), { status: 400 });
  }
  ceremonies.delete(id);
  return record;
}

function startCeremony(response, challenge, type) {
  for (const [key, value] of ceremonies) if (value.expires < Date.now()) ceremonies.delete(key);
  const id = randomBytes(32).toString('base64url');
  ceremonies.set(id, { challenge, type, expires: Date.now() + challengeLifetime });
  response.setHeader('set-cookie', `${ceremonyName}=${id}; ${cookieOptions(300)}`);
}

async function servePage(response, name) {
  const contents = await readFile(path.join(dirname, 'public', name));
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  });
  response.end(contents);
}

async function handle(request, response) {
  const url = new URL(request.url, expectedOrigin);
  if (url.pathname === '/auth/verify' && request.method === 'GET') {
    if (unsign(cookieValue(request, sessionName))) {
      response.writeHead(204, { 'cache-control': 'no-store' });
      return response.end();
    }
    return redirect(response, (await getCredential()) ? loginRedirectPath(request, url) : `/auth/setup?next=${encodeURIComponent(safeNextPath(url.searchParams.get('next') ?? request.headers['x-forwarded-uri'] ?? '/'))}`);
  }
  if (url.pathname === '/auth/setup' && request.method === 'GET') return servePage(response, 'setup.html');
  if (url.pathname === '/auth/login' && request.method === 'GET') return servePage(response, 'login.html');
  if (url.pathname === '/auth/auth.js' && request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    return response.end(await readFile(path.join(dirname, 'public', 'auth.js')));
  }
  if (request.method === 'POST' && url.pathname.startsWith('/auth/')) {
    if (request.headers.origin !== expectedOrigin) return sendJson(response, 403, { error: 'Ungültige Herkunft.' });
    const body = await readJson(request);
    if (url.pathname === '/auth/register/options') {
      if (await getCredential()) return sendJson(response, 409, { error: 'Der Zugang ist bereits eingerichtet.' });
      const options = await generateRegistrationOptions({
        rpName: 'Influence', rpID,
        userID: new Uint8Array(randomBytes(32)), userName: 'influence', userDisplayName: 'Influence',
        attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      startCeremony(response, options.challenge, 'register');
      return sendJson(response, 200, options);
    }
    if (url.pathname === '/auth/register/verify') {
      const active = ceremony(request);
      if (active.type !== 'register' || await getCredential()) return sendJson(response, 409, { error: 'Der Zugang ist bereits eingerichtet.' });
      const verification = await verifyRegistrationResponse({ response: body, expectedChallenge: active.challenge, expectedOrigin, expectedRPID: rpID, requireUserVerification: true });
      if (!verification.verified || !verification.registrationInfo) return sendJson(response, 400, { error: 'Der Passkey konnte nicht bestätigt werden.' });
      const item = verification.registrationInfo.credential;
      const credential = { id: item.id, publicKey: Buffer.from(item.publicKey).toString('base64url'), counter: item.counter, transports: item.transports || [] };
      const tempFile = `${credentialFile}.${randomBytes(8).toString('hex')}.tmp`;
      await writeFile(tempFile, JSON.stringify(credential), { mode: 0o600, flag: 'wx' });
      try {
        await link(tempFile, credentialFile);
      } catch (error) {
        if (error.code === 'EEXIST') return sendJson(response, 409, { error: 'Der Zugang wurde bereits eingerichtet.' });
        throw error;
      } finally {
        await unlink(tempFile).catch(() => {});
      }
      response.setHeader('set-cookie', [`${sessionName}=${signed({ exp: Date.now() + sessionLifetime })}; ${cookieOptions(43200)}`, `${ceremonyName}=; ${cookieOptions(0)}`]);
      return sendJson(response, 200, { redirect: safeNextPath(body.next) });
    }
    if (url.pathname === '/auth/login/options') {
      const credential = await getCredential();
      if (!credential) return sendJson(response, 409, { error: 'Es ist noch kein Passkey eingerichtet.' });
      const options = await generateAuthenticationOptions({ rpID, allowCredentials: [{ id: credential.id, transports: credential.transports }], userVerification: 'required' });
      startCeremony(response, options.challenge, 'login');
      return sendJson(response, 200, options);
    }
    if (url.pathname === '/auth/login/verify') {
      const active = ceremony(request);
      const credential = await getCredential();
      if (active.type !== 'login' || !credential || body.id !== credential.id) return sendJson(response, 400, { error: 'Der Passkey ist ungültig.' });
      const verification = await verifyAuthenticationResponse({
        response: body, expectedChallenge: active.challenge, expectedOrigin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: credential.id, publicKey: new Uint8Array(Buffer.from(credential.publicKey, 'base64url')), counter: credential.counter, transports: credential.transports },
      });
      if (!verification.verified) return sendJson(response, 401, { error: 'Die Anmeldung ist fehlgeschlagen.' });
      credential.counter = verification.authenticationInfo.newCounter;
      const tempFile = `${credentialFile}.${randomBytes(8).toString('hex')}.tmp`;
      await writeFile(tempFile, JSON.stringify(credential), { mode: 0o600, flag: 'wx' });
      await rename(tempFile, credentialFile);
      response.setHeader('set-cookie', [`${sessionName}=${signed({ exp: Date.now() + sessionLifetime })}; ${cookieOptions(43200)}`, `${ceremonyName}=; ${cookieOptions(0)}`]);
      return sendJson(response, 200, { redirect: safeNextPath(body.next) });
    }
    if (url.pathname === '/auth/logout') {
      response.setHeader('set-cookie', `${sessionName}=; ${cookieOptions(0)}`);
      return sendJson(response, 200, { redirect: '/auth/login' });
    }
    return sendJson(response, 404, { error: 'Nicht gefunden.' });
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Nicht gefunden.');
}

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    console.error('Passkey-Anfrage fehlgeschlagen:', error.message);
    if (response.headersSent) return response.end();
    sendJson(response, error.status || 500, { error: error.status ? error.message : 'Interner Fehler.' });
  });
});
server.listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1');

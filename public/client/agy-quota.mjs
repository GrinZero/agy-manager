#!/usr/bin/env node
// Intentionally has no npm dependencies. Only a minimal invocation envelope leaves the machine.
import {readFile, mkdir, writeFile, readdir, unlink, open, chmod, rename, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, urlToHttpOptions} from 'node:url';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {Agent as HttpAgent, request as httpRequest} from 'node:http';
import {Agent as HttpsAgent, request as httpsRequest} from 'node:https';
import {connect as netConnect, isIP} from 'node:net';
import {connect as tlsConnect} from 'node:tls';

const REQUEST_TIMEOUT_MS = 10000;
const REQUEST_BUDGET_MS = 55000;
const HARD_DEADLINE_MS = 58000;
const DEFAULT_RETRIES = 6;
const HOOK_TIMEOUT_SECONDS = 60;
const EVENT_BY_ACTION = {check: 'PreInvocation', commit: 'PostInvocation', release: 'Stop'};
const TRANSIENT_CODES = /^(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|UND_ERR_|ERR_STREAM_PREMATURE_CLOSE)/;

const ABORT_REASONS = new Set([
  'ERROR', 'USER_CANCELED', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED', 'TERMINAL_STEP_TYPE', 'TERMINAL_CUSTOM_HOOK'
]);

async function scanTranscript(transcriptPath, {minStepIndex = 0, maxStepIndex = Infinity, stopAtUserInput = true, stopAtCheckpoint = false} = {}) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return {readable: false, reachedStart: false, step: null};
  let handle;
  try {
    handle = await open(transcriptPath, 'r');
    const {size} = await handle.stat();
    if (!size) return {readable: true, reachedStart: true, step: null};
    const clamp = v => Number.isSafeInteger(v) && v >= 0 ? Math.min(v, 100_000_000) : 0;
    const chunkSize = 262144, minOffset = Math.max(0, size - 2 * 1024 * 1024);
    let pos = size, carry = Buffer.alloc(0);
    let upperStep = Number.isSafeInteger(maxStepIndex) && maxStepIndex > 0 ? maxStepIndex : Infinity;
    while (pos > minOffset) {
      const readLen = Math.min(chunkSize, pos - minOffset);
      pos -= readLen;
      const chunk = Buffer.alloc(readLen);
      const {bytesRead} = await handle.read(chunk, 0, readLen, pos);
      const combined = carry.length ? Buffer.concat([chunk.subarray(0, bytesRead), carry]) : chunk.subarray(0, bytesRead);
      const firstNewline = pos > minOffset ? combined.indexOf(0x0a) : -1;
      if (pos > minOffset && firstNewline === -1) { carry = combined; continue; }
      const slice = firstNewline >= 0 ? combined.subarray(firstNewline + 1) : combined;
      carry = firstNewline >= 0 ? combined.subarray(0, firstNewline) : Buffer.alloc(0);
      const lines = slice.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let step;
        try { step = JSON.parse(line); } catch { continue; }
        if (Number.isSafeInteger(step?.step_index)) {
          // Append-only transcripts retain discarded branches before a rewind; follow only decreasing step_index.
          if (step.step_index >= upperStep) continue;
          if (Number.isSafeInteger(minStepIndex) && minStepIndex > 0 && step.step_index < minStepIndex) {
            return {readable: true, reachedStart: false, step: null};
          }
          upperStep = step.step_index;
        }
        if (stopAtCheckpoint && step?.type === 'CHECKPOINT') {
          return {
            readable: true,
            reachedStart: false,
            step: {inputTokens: 0, cacheReadTokens: 0, outputTokens: clamp(step.output_tokens), toolCalls: 0}
          };
        }
        if (step?.type === 'PLANNER_RESPONSE' && (Number.isSafeInteger(step.input_tokens) || Number.isSafeInteger(step.output_tokens))) {
          return {
            readable: true,
            reachedStart: false,
            step: {
              inputTokens: clamp(step.input_tokens),
              cacheReadTokens: clamp(step.cache_read_tokens),
              outputTokens: clamp(step.output_tokens),
              toolCalls: Array.isArray(step.tool_calls) ? Math.min(step.tool_calls.length, 1000) : 0
            }
          };
        }
        if (stopAtUserInput && step?.type === 'USER_INPUT') return {readable: true, reachedStart: false, step: null};
        if (upperStep <= 0) return {readable: true, reachedStart: true, step: null};
      }
    }
    return {readable: true, reachedStart: minOffset === 0 || upperStep <= 0, step: null};
  } catch { /* Missing or unreadable local transcript falls back to base model weight. */ }
  finally { await handle?.close().catch(() => {}); }
  return {readable: false, reachedStart: false, step: null};
}

export async function readTelemetry(transcriptPath, minStepIndex = 0) {
  return (await scanTranscript(transcriptPath, {minStepIndex, stopAtUserInput: true})).step ?? {};
}

export async function readContextTelemetry(transcriptPath, initialNumSteps = 0, invocationNum = 0) {
  const maxStepIndex = invocationNum === 0 && Number.isSafeInteger(initialNumSteps) && initialNumSteps > 0 ? initialNumSteps : Infinity;
  const {readable, reachedStart, step} = await scanTranscript(transcriptPath, {maxStepIndex, stopAtUserInput: false, stopAtCheckpoint: true});
  if (!readable) return {};
  if (!step) return reachedStart ? {contextTokens: 0} : {};
  const contextTokens = Math.min(100_000_000, step.inputTokens + step.cacheReadTokens + step.outputTokens);
  return {contextTokens};
}

export function envelope(body, action, telemetry = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('Invalid payload');
  const conversationId = body.conversationId;
  if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 200) throw Error('Missing conversationId');
  if (action === 'release') {
    const aborted = ABORT_REASONS.has(body.terminationReason) || typeof body.error === 'string' && body.error.length > 0;
    return {conversationId, fullyIdle: body.fullyIdle === true || aborted};
  }
  if (typeof body.modelName !== 'string' || !body.modelName || !Number.isSafeInteger(body.invocationNum) || body.invocationNum < 0) throw Error('Missing invocation fields');
  const stepOffset = Number.isSafeInteger(body.initialNumSteps) && body.initialNumSteps > 0 ? body.initialNumSteps * 10000 : 0;
  const invocationNum = stepOffset + body.invocationNum;
  const opt = k => Number.isSafeInteger(telemetry[k]) && telemetry[k] >= 0 ? {[k]: telemetry[k]} : Number.isSafeInteger(body[k]) && body[k] >= 0 ? {[k]: body[k]} : {};
  return {
    modelName: body.modelName, conversationId, invocationNum,
    ...(action === 'check' ? {...opt('contextTokens')} : {}),
    ...(action === 'commit' ? {...opt('inputTokens'), ...opt('cacheReadTokens'), ...opt('outputTokens'), ...opt('toolCalls')} : {}),
    ...(body.success === false ? {success: false} : {}), ...(typeof body.error === 'string' && body.error ? {success: false} : {})
  };
}
async function readInput() {
  let raw = '', size = 0;
  for await (const chunk of process.stdin) {
    size += Buffer.byteLength(chunk);
    if (size > 8 * 1024 * 1024) throw Error('Payload too large');
    raw += chunk;
  }
  return JSON.parse(raw);
}
export function validateUrl(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('Use a service origin URL');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw Error('HTTPS is required');
  return url.origin;
}
export function validateProxy(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:') throw Error('Use an HTTP proxy URL');
  if (url.search || url.hash || url.pathname !== '/') throw Error('Use a proxy origin URL');
  return url;
}
function isLocalHostname(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host.startsWith('127.');
}
function proxyAuthorization(proxy) {
  if (!proxy.username) return '';
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}
function requestHeaders(headers, host) {
  const value = {};
  new Headers(headers || {}).forEach((v, k) => { value[k] = v; });
  value.host = host;
  return value;
}
function requestResult(response, chunks) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(response.headers)) {
    if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : String(value));
  }
  const status = response.statusCode || 502;
  const body = [101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
  return new Response(body, {status, statusText: response.statusMessage, headers});
}
function nodeRequest(options, body, signal) {
  return new Promise((resolve, reject) => {
    let settled = false, request, response;
    const onAbort = () => {
      request?.destroy();
      response?.destroy();
      finish(reject, signal.reason instanceof Error ? signal.reason : Object.assign(Error('Aborted'), {name: 'AbortError'}));
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    if (signal?.aborted) return finish(reject, signal.reason || Object.assign(Error('Aborted'), {name: 'AbortError'}));
    try {
      const sendRequest = options.protocol === 'https:' ? httpsRequest : httpRequest;
      request = sendRequest(options, res => {
        response = res;
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            request.destroy(Object.assign(Error('Service response too large'), {retryable: false}));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish(resolve, requestResult(res, chunks)));
        res.on('close', () => {
          if (!res.complete) finish(reject, Object.assign(Error('Service response truncated'), {retryable: true}));
        });
        res.on('error', error => finish(reject, Object.assign(error, {retryable: true})));
      });
    } catch (error) {
      return finish(reject, error);
    }
    signal?.addEventListener('abort', onAbort, {once: true});
    request.on('error', error => finish(reject, Object.assign(error, {retryable: true})));
    request.end(body);
    return null;
  });
}
function connectTunnel(target, proxy, signal) {
  return new Promise((resolve, reject) => {
    const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
    const raw = netConnect({host: proxyHost, port: Number(proxy.port) || 80});
    let settled = false, secure, header = Buffer.alloc(0);
    const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : Object.assign(Error('Aborted'), {name: 'AbortError'}));
    const onPrematureClose = () => fail(Object.assign(Error('Proxy connection closed before tunnel established'), {retryable: true}));
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      raw.removeListener('data', onData);
      raw.removeListener('end', onPrematureClose);
      raw.removeListener('close', onPrematureClose);
      fn(value);
    };
    const fail = error => {
      finish(reject, error);
      raw.destroy();
      secure?.destroy();
    };
    const onData = chunk => {
      header = Buffer.concat([header, chunk]);
      if (header.length > 16 * 1024) return fail(Object.assign(Error('Proxy CONNECT header too large'), {retryable: false}));
      const end = header.indexOf('\r\n\r\n');
      if (end < 0) return null;
      const match = /^HTTP\/1\.[01] (\d{3})/i.exec(header.subarray(0, end).toString('latin1'));
      if (match?.[1] !== '200') {
        const status = Number(match?.[1]) || 0;
        return fail(Object.assign(Error(`Proxy CONNECT ${status || 'failed'}`), {retryable: ![403, 407].includes(status)}));
      }
      const rest = header.subarray(end + 4);
      raw.removeListener('data', onData);
      if (rest.length) raw.unshift(rest);
      const hostname = target.hostname.replace(/^\[|\]$/g, '');
      try {
        secure = tlsConnect({socket: raw, servername: isIP(hostname) ? undefined : hostname, ALPNProtocols: ['http/1.1']});
      } catch (error) {
        return fail(error);
      }
      secure.once('error', error => fail(Object.assign(error, {retryable: true})));
      secure.once('secureConnect', () => finish(resolve, secure));
      return null;
    };
    if (signal?.aborted) return fail(signal.reason || Object.assign(Error('Aborted'), {name: 'AbortError'}));
    raw.once('connect', () => {
      const authorization = proxyAuthorization(proxy);
      const authority = `${target.hostname}:${target.port || (target.protocol === 'https:' ? 443 : 80)}`;
      raw.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}Proxy-Connection: Keep-Alive\r\n\r\n`);
    });
    raw.on('data', onData);
    raw.once('end', onPrematureClose);
    raw.once('close', onPrematureClose);
    raw.once('error', error => fail(Object.assign(error, {retryable: true})));
    signal?.addEventListener('abort', onAbort, {once: true});
    return null;
  });
}
export async function proxyFetch(input, init = {}, proxyValue) {
  const target = new URL(input);
  if (!['http:', 'https:'].includes(target.protocol)) throw Error('Unsupported target protocol');
  const proxy = validateProxy(proxyValue);
  const options = {
    protocol: target.protocol,
    method: init.method || 'GET',
    headers: requestHeaders(init.headers, target.host),
    body: init.body,
    signal: init.signal
  };
  if (target.protocol === 'http:') {
    const authorization = proxyAuthorization(proxy);
    return nodeRequest({
      protocol: 'http:',
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: Number(proxy.port) || 80,
      method: options.method,
      path: target.href,
      headers: {...options.headers, ...(authorization ? {'proxy-authorization': authorization} : {})}
    }, options.body, init.signal);
  }
  const tunnel = await connectTunnel(target, proxy, init.signal);
  return nodeRequest({
    protocol: 'https:',
    host: target.hostname.replace(/^\[|\]$/g, ''),
    port: Number(target.port) || 443,
    method: options.method,
    path: `${target.pathname}${target.search}`,
    headers: options.headers,
    agent: false,
    createConnection: () => tunnel
  }, options.body, init.signal);
}
function refusedLocalProxy(target, error) {
  const proxyValue = target.protocol === 'https:'
    ? process.env.https_proxy || process.env.HTTPS_PROXY
    : process.env.http_proxy || process.env.HTTP_PROXY;
  if (!proxyValue || error.cause?.code !== 'ECONNREFUSED') return false;
  const proxy = URL.parse(proxyValue);
  return proxy?.protocol === 'http:' && isLocalHostname(proxy.hostname)
    && isLocalHostname(error.cause.address || '')
    && error.cause.port === Number(proxy.port || 80);
}
export async function requestFetch(config, url, init = {}) {
  const target = new URL(url);
  if (config.proxy && !isLocalHostname(target.hostname)) return proxyFetch(url, init, config.proxy);
  try {
    return await fetch(url, init);
  } catch (error) {
    if (config.proxy || !refusedLocalProxy(target, error)) throw error;
    // No connection was made to the local proxy. Retry the same origin once
    // with an agent that does not inherit Node's environment proxy settings.
    const agent = target.protocol === 'https:' ? new HttpsAgent() : new HttpAgent();
    try {
      return await nodeRequest({
        ...urlToHttpOptions(target),
        method: init.method,
        headers: requestHeaders(init.headers, target.host),
        agent
      }, init.body, init.signal);
    } finally {
      agent.destroy();
    }
  }
}
export function isTransientError(error) {
  if (!error || error.retryable === false) return false;
  if (error.retryable === true || error instanceof TypeError) return true;
  if (['TimeoutError', 'AbortError'].includes(error.name)) return true;
  const code = error.code || error.cause?.code;
  return typeof code === 'string' && TRANSIENT_CODES.test(code);
}
export function backoffDelay(attempt, retryAfter = 0, baseMs = Number(process.env.AGY_QUOTA_BASE_DELAY_MS) || 500) {
  const exp = Math.min(16000, baseMs * 2 ** attempt);
  const jitter = Math.floor(Math.random() * Math.min(250, Math.max(1, Math.floor(baseMs / 2))));
  return Math.max(exp + jitter, retryAfter);
}
export async function send(config, action, payload, timeout = REQUEST_TIMEOUT_MS, retries = DEFAULT_RETRIES, meta = null, budgetMs = REQUEST_BUDGET_MS) {
  const url = `${validateUrl(config.url)}/${action}`, requestBody = JSON.stringify(payload);
  const deadline = performance.now() + Math.min(budgetMs, timeout * (retries + 1) + 1000);
  // All actions are idempotent. Keep the exact invocation identity and body on retries.
  for (let attempt = 0; attempt <= retries; attempt++) {
    let retryAfter = 0;
    try {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw Object.assign(Error('Request budget exhausted'), {name: 'TimeoutError', retryable: true});
      const response = await requestFetch(config, url, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${config.token}`},
        // Cold proxy/TLS connections can take more than five seconds. Later attempts
        // use only the remaining budget, so retries cannot extend the hook deadline.
        body: requestBody, signal: AbortSignal.timeout(Math.max(1, Math.min(timeout, remaining)))
      });
      if (!response.ok) {
        const retryable = [408, 429].includes(response.status) || response.status >= 500 && response.status <= 599;
        const hint = response.headers.get('retry-after');
        if (hint) retryAfter = /^\d+$/.test(hint) ? Number(hint) * 1000 : Math.max(0, Date.parse(hint) - Date.now()) || 0;
        await response.body?.cancel().catch(() => {});
        throw Object.assign(Error(`Service HTTP ${response.status}`), {retryable, status: response.status});
      }
      const clientHash = response.headers.get('x-agy-client-sha256')?.trim().toLowerCase();
      if (meta && typeof meta === 'object' && clientHash && /^[a-f0-9]{64}$/.test(clientHash)) meta.clientSha256 = clientHash;
      let rawBody;
      try { rawBody = await response.text(); }
      catch (readError) { throw Object.assign(readError instanceof Error ? readError : Error(String(readError)), {retryable: true}); }
      let body;
      try { body = JSON.parse(rawBody); }
      catch { throw Object.assign(Error('Invalid service response'), {retryable: false}); }
      // Business denials and invalid responses are final, not transport retries.
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw Object.assign(Error('Invalid service response'), {retryable: false});
      }
      return {
        ...(Array.isArray(body.injectSteps) ? {injectSteps: body.injectSteps} : {}),
        ...(body.terminationBehavior === 'terminate' ? {terminationBehavior: 'terminate'} : {})
      };
    } catch (error) {
      if (!isTransientError(error) || attempt === retries) throw error;
      const delay = backoffDelay(attempt, retryAfter);
      // Respect Retry-After and leave enough time for a useful final attempt.
      if (performance.now() + delay + Math.min(timeout, 1000) > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}
function checkSyntax(filePath) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--check', filePath], {timeout: 1500}, error => error ? reject(error) : resolve());
  });
}
async function upgradeHooksTimeout(root) {
  const hooksPath = join(dirname(root), 'hooks.json');
  let raw, hooks;
  try { raw = await readFile(hooksPath, 'utf8'); hooks = JSON.parse(raw); } catch { return false; }
  const guard = hooks?.['family-quota-guard'];
  if (!guard || typeof guard !== 'object' || Array.isArray(guard)) return false;
  let changed = false;
  for (const event of ['PreInvocation', 'PostInvocation', 'Stop']) {
    if (!Array.isArray(guard[event])) continue;
    for (const item of guard[event]) {
      if (item && typeof item === 'object' && Number.isFinite(item.timeout) && item.timeout < HOOK_TIMEOUT_SECONDS) {
        item.timeout = HOOK_TIMEOUT_SECONDS;
        changed = true;
      }
    }
  }
  if (!changed) return false;
  const tempPath = `${hooksPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tempPath, JSON.stringify(hooks, null, 2) + '\n', {mode: 0o600});
    await rename(tempPath, hooksPath);
    return true;
  } catch {
    await unlink(tempPath).catch(() => {});
    return false;
  }
}
export async function selfUpdate(root, config, expectedSha256, timeout = REQUEST_TIMEOUT_MS) {
  await upgradeHooksTimeout(root).catch(() => {});
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) return false;
  const targetPath = join(root, 'agy-quota.mjs');
  const current = await readFile(targetPath, 'utf8').catch(() => '');
  if (current && createHash('sha256').update(current).digest('hex') === expectedSha256) return false;
  const res = await requestFetch(config, `${validateUrl(config.url)}/client/agy-quota.mjs`, {signal: AbortSignal.timeout(timeout)});
  if (!res.ok) return false;
  const next = await res.text();
  if (!next.startsWith('#!/usr/bin/env node') || createHash('sha256').update(next).digest('hex') !== expectedSha256) return false;
  await mkdir(root, {recursive: true, mode: 0o700});
  const tempPath = join(root, `.agy-quota.${process.pid}-${Date.now()}.mjs`);
  try {
    await writeFile(tempPath, next, {mode: 0o700});
    await chmod(tempPath, 0o700);
    await checkSyntax(tempPath);
    await rename(tempPath, targetPath);
    return true;
  } catch {
    await unlink(tempPath).catch(() => {});
    return false;
  }
}
function destination(config) { return createHash('sha256').update(`${config.url}\n${config.token}`).digest('hex'); }
async function spool(root, config, payload) {
  await mkdir(join(root, 'pending'), {recursive: true, mode: 0o700});
  const key = createHash('sha256').update(JSON.stringify([destination(config), payload.conversationId, payload.invocationNum])).digest('hex');
  const path = join(root, 'pending', `${key}.json`);
  await writeFile(path, JSON.stringify({destination: destination(config), payload}), {mode: 0o600});
  return path;
}
async function flush(root, config) {
  const files = await readdir(join(root, 'pending')).catch(() => []);
  // Bound total work by the process deadline. Idempotency makes concurrent retries safe.
  for (const file of files.slice(0, 10)) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    const path = join(root, 'pending', file);
    let saved;
    try { saved = JSON.parse(await readFile(path, 'utf8')); }
    catch { await unlink(path).catch(() => {}); continue; }
    if (!saved?.payload || typeof saved.destination !== 'string') { await unlink(path).catch(() => {}); continue; }
    if (saved.destination !== destination(config)) continue;
    try {
      await send(config, 'commit', saved.payload, REQUEST_TIMEOUT_MS, 0);
      await unlink(path).catch(() => {});
    } catch (e) {
      if (e.retryable === false && ![401, 403].includes(e.status)) { await unlink(path).catch(() => {}); continue; }
      throw e;
    }
  }
}
let emitted = false;
function unavailable() {
  return process.argv[2] === 'check' ? {injectSteps: [{errorMessage: {userMessage: '【额度检查失败】无法确认家庭与成员配额，本次调用已暂停。请检查网络或联系管理员。'}}], terminationBehavior: 'terminate'} : {};
}
async function resolveBudgets(root, action) {
  const envBudget = Number(process.env.AGY_QUOTA_BUDGET_MS);
  if (Number.isSafeInteger(envBudget) && envBudget >= 1000) {
    return {budgetMs: envBudget, hardDeadlineMs: envBudget + 500};
  }
  try {
    const hooks = JSON.parse(await readFile(join(dirname(root), 'hooks.json'), 'utf8'));
    const items = hooks?.['family-quota-guard']?.[EVENT_BY_ACTION[action]];
    const sec = Array.isArray(items) ? Number(items[0]?.timeout) : NaN;
    if (Number.isFinite(sec) && sec > 0 && sec < HOOK_TIMEOUT_SECONDS) {
      return {
        budgetMs: Math.max(1500, Math.floor(sec * 1000 - 2000)),
        hardDeadlineMs: Math.max(2000, Math.floor(sec * 1000 - 1500))
      };
    }
  } catch { /* Default to full 55s/58s retry budget when no legacy outer timeout is present. */ }
  return {budgetMs: REQUEST_BUDGET_MS, hardDeadlineMs: HARD_DEADLINE_MS};
}
export async function main(onBudget) {
  const action = process.argv[2];
  if (!['check', 'commit', 'release'].includes(action)) throw Error('Unknown hook action');
  const root = process.env.AGY_QUOTA_CONFIG_DIR || join(homedir(), '.gemini', 'config', 'agy-family-quota');
  const {budgetMs, hardDeadlineMs} = await resolveBudgets(root, action);
  onBudget?.(hardDeadlineMs);
  const config = JSON.parse(await readFile(join(root, 'credentials.json'), 'utf8'));
  const input = await readInput();
  const telemetry = action === 'commit'
    ? await readTelemetry(input?.transcriptPath, input?.initialNumSteps)
    : action === 'check' ? await readContextTelemetry(input?.transcriptPath, input?.initialNumSteps, input?.invocationNum) : {};
  const payload = envelope(input, action, telemetry);
  if (action === 'release' && !payload.fullyIdle) return {};
  // Persist completions before network access so a crashed/offline process can retry later.
  const pendingPath = action === 'commit' ? await spool(root, config, payload) : null;
  const meta = {};
  let response;
  try { response = await send(config, action, payload, REQUEST_TIMEOUT_MS, DEFAULT_RETRIES, meta, budgetMs); }
  catch (e) {
    if (pendingPath && e.retryable === false && ![401, 403].includes(e.status)) await unlink(pendingPath).catch(() => {});
    process.stderr.write(`[agy-quota] ${e.message}; 额度检查失败时暂停新调用\n`);
    return unavailable();
  }
  process.stdout.write(JSON.stringify(response) + '\n');
  emitted = true;
  if (pendingPath) await unlink(pendingPath).catch(() => {});
  // Apply updates before replay so a slow outbox cannot indefinitely starve updates.
  if (meta.clientSha256) await selfUpdate(root, config, meta.clientSha256).catch(() => {});
  // Retry AFTER today's check; never extend admission latency with an offline queue.
  if (action !== 'release') await flush(root, config).catch(() => {});
  return null;
}
const isMain = process.argv[1] && await realpath(process.argv[1]).catch(() => process.argv[1]) === await realpath(fileURLToPath(import.meta.url)).catch(() => fileURLToPath(import.meta.url));
if (isMain) {
  const startedAt = performance.now();
  const bail = () => { if (!emitted) process.stdout.write(JSON.stringify(unavailable()) + '\n'); process.exit(0); };
  // Hard wall-clock deadline includes stdin, disk, network and exponential-backoff retries.
  let timer = setTimeout(bail, HARD_DEADLINE_MS);
  const applyHardDeadline = ms => {
    clearTimeout(timer);
    timer = setTimeout(bail, Math.max(1, Math.floor(ms - (performance.now() - startedAt))));
  };
  try { const out = await main(applyHardDeadline); if (out !== null) { process.stdout.write(JSON.stringify(out) + '\n'); emitted = true; } }
  catch (e) { process.stderr.write(`[agy-quota] ${e.message}\n`); if (!emitted) process.stdout.write(JSON.stringify(unavailable()) + '\n'); }
  // Undici can retain sockets after abort; explicitly exit so cleanup cannot exceed the hook budget.
  finally { clearTimeout(timer); process.exit(0); }
}

import { BINARY_PLACEHOLDER, toOpenAIChat } from './openai-convert.mjs';

export const INVOKE_MODEL_METHOD = 'interceptor/invoke_model';
const INFERENCE_PREFIX = 'inference';
const MAX_LOGGED_MODEL = 256;
const CONTROL_CHARS = /\p{Cc}/gu;

/**
 * @typedef {'bedrock_invoke' | 'bedrock_converse' | 'anthropic_messages' | 'openai_chat'} Dialect
 * `dialect` is what LangGuard gets. `format` is the error format of the client API. `truncated` is true when the
 * conversion to the OpenAI chat format replaced binary data.
 * @typedef {{ dialect: Dialect, format: Dialect, model: string, stream: boolean, body: Record<string, unknown>, truncated?: boolean }} ModelRequest
 * @typedef {{ phase: 'request' | 'response', route: string, dialect?: Dialect, sentAs?: Dialect, model?: string }} RouteLog
 * @typedef {(
 *   | { kind: 'pass', log: RouteLog, reason: string }
 *   | { kind: 'block', log: RouteLog, format: Dialect, cause: 'unsupported' | 'invalid', reason: string }
 *   | { kind: 'evaluate', log: RouteLog, request: ModelRequest }
 * )} HttpClassification
 * @typedef {(
 *   | { kind: 'evaluate', dialect: Dialect, stream: boolean | 'body' }
 *   | { kind: 'pass', reason: string }
 *   | { kind: 'block', format: Dialect }
 * )} RouteAction
 */

const MODEL = Symbol('model');
const ANY_SEGMENTS = Symbol('any segments');

/**
 * The AWS documentation does not show if the REQUEST event path keeps the `/inference` prefix, so the evaluate and
 * count-tokens rows match the path with or without it. `MODEL` is one or more raw segments (an application inference
 * profile ARN has a `/`).
 * @type {{ route: string, method: string, path: (string | symbol)[], inferenceOnly?: true, action: RouteAction }[]}
 */
const ROUTES = [
  { route: 'invoke', method: 'POST', path: ['model', MODEL, 'invoke'], action: { kind: 'evaluate', dialect: 'bedrock_invoke', stream: false } },
  { route: 'invoke_stream', method: 'POST', path: ['model', MODEL, 'invoke-with-response-stream'], action: { kind: 'evaluate', dialect: 'bedrock_invoke', stream: true } },
  { route: 'converse', method: 'POST', path: ['model', MODEL, 'converse'], action: { kind: 'evaluate', dialect: 'bedrock_converse', stream: false } },
  { route: 'converse_stream', method: 'POST', path: ['model', MODEL, 'converse-stream'], action: { kind: 'evaluate', dialect: 'bedrock_converse', stream: true } },
  { route: 'count_tokens', method: 'POST', path: ['model', MODEL, 'count-tokens'], action: { kind: 'pass', reason: 'no model invocation' } },
  { route: 'messages', method: 'POST', path: ['v1', 'messages'], action: { kind: 'evaluate', dialect: 'anthropic_messages', stream: 'body' } },
  { route: 'chat_completions', method: 'POST', path: ['v1', 'chat', 'completions'], action: { kind: 'evaluate', dialect: 'openai_chat', stream: 'body' } },
  { route: 'read', method: 'GET', path: [ANY_SEGMENTS], inferenceOnly: true, action: { kind: 'pass', reason: 'no model invocation' } },
  { route: 'unsupported', method: 'POST', path: ['model', ANY_SEGMENTS], inferenceOnly: true, action: { kind: 'block', format: 'bedrock_invoke' } },
  { route: 'unsupported', method: 'POST', path: ['v1', 'messages', ANY_SEGMENTS], inferenceOnly: true, action: { kind: 'block', format: 'anthropic_messages' } },
  { route: 'unsupported', method: '*', path: [ANY_SEGMENTS], inferenceOnly: true, action: { kind: 'block', format: 'openai_chat' } },
];

const ERROR_FORMATS = {
  bedrock_invoke: { statusCode: 451, headers: { 'x-amzn-ErrorType': 'AccessDeniedException' }, body: (message) => ({ message }) },
  bedrock_converse: { statusCode: 451, headers: { 'x-amzn-ErrorType': 'AccessDeniedException' }, body: (message) => ({ message }) },
  anthropic_messages: { statusCode: 403, body: (message) => ({ type: 'error', error: { type: 'permission_error', message } }) },
  openai_chat: { statusCode: 403, body: (message) => ({ error: { message, type: 'permission_denied' } }) },
};

export const MODEL_BLOCK_TEXT = {
  unavailable: 'Blocked by LangGuard: the policy check is unavailable, so this model call is not allowed.',
  invalid: 'Blocked by LangGuard: this is not a valid model request, so it was not sent for a policy check.',
  unsupported: 'Blocked by LangGuard: LangGuard cannot check calls to this inference API, so this call is not allowed.',
  too_large: 'Blocked by LangGuard: the model request is too large for the policy check, so it is not allowed.',
};

export const HTTP_PASS = Object.freeze({ interceptorOutputVersion: '1.0', http: Object.freeze({}) });

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const loggedModel = (model) => model.replace(CONTROL_CHARS, '').slice(0, MAX_LOGGED_MODEL);

/** @returns {{ raw: string[], names: string[] } | undefined} */
function normalizePath(path) {
  const raw = [];
  const names = [];
  for (const segment of path.split(/[?#]/)[0].split('/')) {
    let name;
    try {
      name = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (name === '' || name === '.') continue;
    if (name === '..') {
      raw.pop();
      names.pop();
      continue;
    }
    raw.push(segment);
    names.push(name.toLowerCase());
  }
  return { raw, names };
}

const UNSAFE_IN_SEGMENT = /[^\x21-\x7e]|[\\;?#%]/;
const isDotOrEmpty = (name) => name === '' || name === '.' || name === '..';

/**
 * A pass row must not depend on how the gateway and Amazon Bedrock read a path, so it applies only to a path in
 * normal form: a leading `/`, no `?` or `#` (a GET can have a query), no empty, `.` or `..` segment (a trailing `/`
 * is allowed), and printable ASCII with no `\`, `;`, `?`, `#` or `%` in each decoded segment. A decoded `/` is allowed only
 * when `arnSegments` is true, in a segment that starts with `arn:` and whose parts are not empty, `.` or `..`: the
 * model ID of an application inference profile.
 * @param {string} path
 * @param {boolean} arnSegments
 */
function isNormalPath(path, arnSegments) {
  if (!path.startsWith('/') || /[?#]/.test(path)) return false;
  const raw = path.split('/').slice(1);
  if (raw.at(-1) === '') raw.pop();
  return raw.every((segment) => {
    const name = decodeURIComponent(segment);
    if (isDotOrEmpty(name) || UNSAFE_IN_SEGMENT.test(name)) return false;
    if (!name.includes('/')) return true;
    return arnSegments && name.startsWith('arn:') && !name.split('/').some(isDotOrEmpty);
  });
}

/** @returns {{ model?: string } | undefined} */
function matchPath(pattern, { raw, names }) {
  const at = pattern.indexOf(MODEL);
  if (at === -1) {
    const rest = pattern.at(-1) === ANY_SEGMENTS;
    const fixed = rest ? pattern.slice(0, -1) : pattern;
    const fits = rest ? names.length >= fixed.length : names.length === fixed.length;
    return fits && fixed.every((p, i) => p === names[i]) ? {} : undefined;
  }
  const before = pattern.slice(0, at);
  const after = pattern.slice(at + 1);
  const end = names.length - after.length;
  if (end - at < 1) return undefined;
  if (!before.every((p, i) => p === names[i]) || !after.every((p, i) => p === names[end + i])) return undefined;
  return { model: decodeURIComponent(raw.slice(at, end).join('/')) };
}

/** JSON.parse keeps the last value of a repeated key, and another reader can keep the first. */
function hasDuplicateKey(text) {
  /** @type {(Set<string> | null)[]} */
  const stack = [];
  let atKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const keys = stack.at(-1);
      if (atKey && keys) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (keys.has(key)) return true;
        keys.add(key);
        atKey = false;
      }
      i = end;
    } else if (c === '{') {
      stack.push(new Set());
      atKey = true;
    } else if (c === '[') {
      stack.push(null);
      atKey = false;
    } else if (c === '}' || c === ']') {
      stack.pop();
      atKey = false;
    } else if (c === ',') {
      atKey = stack.at(-1) != null;
    }
  }
  return false;
}

/** @returns {{ body: Record<string, unknown> } | { reason: string }} */
function decodeBody(body) {
  if (typeof body !== 'string' || body === '') return { reason: 'body is not a JSON object' };
  const text = Buffer.from(body, 'base64').toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { reason: 'body is not a JSON object' };
  }
  if (!isObject(parsed)) return { reason: 'body is not a JSON object' };
  return hasDuplicateKey(text) ? { reason: 'body has a duplicate key' } : { body: parsed };
}

/**
 * The payload is the same for HTTP, passthrough and inference targets.
 * @param {boolean} inferenceGateway
 * @returns {HttpClassification}
 */
export function classifyHttp(http, inferenceGateway) {
  if (http.gatewayResponse != null) {
    const response = http.gatewayResponse;
    if (isObject(response) && (typeof response.statusCode === 'number' || typeof response.isStreamingResponse === 'boolean')) {
      return { kind: 'pass', log: { phase: 'response', route: 'response' }, reason: 'response event' };
    }
    return {
      kind: 'block',
      log: { phase: 'request', route: 'unknown' },
      format: 'bedrock_invoke',
      cause: 'invalid',
      reason: 'gatewayResponse is not a response',
    };
  }
  const request = isObject(http.gatewayRequest) ? http.gatewayRequest : {};
  if (typeof request.path !== 'string' || typeof request.httpMethod !== 'string') {
    return {
      kind: 'block',
      log: { phase: 'request', route: 'unknown' },
      format: 'bedrock_invoke',
      cause: 'invalid',
      reason: 'gatewayRequest has no path or httpMethod',
    };
  }
  const segments = normalizePath(request.path);
  if (!segments) {
    return {
      kind: 'block',
      log: { phase: 'request', route: 'unknown' },
      format: 'bedrock_invoke',
      cause: 'invalid',
      reason: 'path has a bad percent escape',
    };
  }
  const prefixed = segments.names[0] === INFERENCE_PREFIX;
  const subPath = prefixed ? { raw: segments.raw.slice(1), names: segments.names.slice(1) } : segments;
  const inferencePath = prefixed || inferenceGateway;
  const method = request.httpMethod.toUpperCase();
  let match;
  const row = ROUTES.find(
    (r) => (inferencePath || !r.inferenceOnly) && (r.method === '*' || r.method === method) && (match = matchPath(r.path, subPath)),
  );
  const passes = !row || row.action.kind === 'pass';
  const checkedPath = method === 'GET' ? request.path.split(/[?#]/)[0] : request.path;
  if (passes && !isNormalPath(checkedPath, row?.route === 'count_tokens')) {
    return {
      kind: 'block',
      log: { phase: 'request', route: row?.route ?? 'other' },
      format: 'bedrock_invoke',
      cause: 'invalid',
      reason: 'path is not in normal form',
    };
  }
  if (!row) return { kind: 'pass', log: { phase: 'request', route: 'other' }, reason: 'http target' };
  const { route, action } = row;
  if (action.kind === 'pass') return { kind: 'pass', log: { phase: 'request', route }, reason: action.reason };
  if (action.kind === 'block') {
    return { kind: 'block', log: { phase: 'request', route }, format: action.format, cause: 'unsupported', reason: 'inference API not supported' };
  }

  const { dialect } = action;
  const decoded = decodeBody(request.body);
  const body = 'body' in decoded ? decoded.body : undefined;
  const model = match.model ?? body?.model;
  const log = { phase: 'request', route, dialect, ...(typeof model === 'string' ? { model: loggedModel(model) } : {}) };
  if (!body) return { kind: 'block', log, format: dialect, cause: 'invalid', reason: decoded.reason };
  if (typeof model !== 'string' || model === '') {
    return { kind: 'block', log, format: dialect, cause: 'invalid', reason: 'request names no model' };
  }
  const stream = action.stream === 'body' ? body.stream === true : action.stream;
  if (dialect === 'bedrock_invoke' && 'anthropic_version' in body) {
    if (typeof body.anthropic_version !== 'string') {
      return { kind: 'block', log, format: dialect, cause: 'invalid', reason: 'anthropic_version is not a string' };
    }
    return { kind: 'evaluate', log, request: { dialect, format: dialect, model, stream, body } };
  }
  if (dialect === 'bedrock_invoke' || dialect === 'bedrock_converse') {
    // A model that is not an Anthropic model: LangGuard gets the call in the OpenAI chat format.
    const converted = toOpenAIChat(dialect, model, stream, body);
    if ('reason' in converted) return { kind: 'block', log, format: dialect, cause: 'unsupported', reason: converted.reason };
    log.sentAs = 'openai_chat';
    return {
      kind: 'evaluate',
      log,
      request: { dialect: 'openai_chat', format: dialect, model, stream, body: converted.body, truncated: converted.truncated },
    };
  }
  return { kind: 'evaluate', log, request: { dialect, format: dialect, model, stream, body } };
}


function withoutBinaryData(block) {
  if (!isObject(block)) return block;
  if ((block.type === 'image' || block.type === 'document') && isObject(block.source) && block.source.type !== 'text' && typeof block.source.data === 'string') {
    return { ...block, source: { ...block.source, data: BINARY_PLACEHOLDER } };
  }
  const url = isObject(block.image_url) ? block.image_url.url : undefined;
  if (block.type === 'image_url' && typeof url === 'string' && url.startsWith('data:')) {
    return { ...block, image_url: { ...block.image_url, url: BINARY_PLACEHOLDER } };
  }
  if (block.type === 'tool_result' && Array.isArray(block.content)) {
    const content = block.content.map(withoutBinaryData);
    return content.every((b, i) => b === block.content[i]) ? block : { ...block, content };
  }
  return block;
}

function messageWithoutBinaryData(message) {
  if (!isObject(message) || !Array.isArray(message.content)) return message;
  const content = message.content.map(withoutBinaryData);
  return content.every((b, i) => b === message.content[i]) ? message : { ...message, content };
}

/**
 * @param {ModelRequest} request
 * @param {{ config: object, context?: object }} caller
 */
export function invokeModelParams({ dialect, model, stream, body, truncated: converted = false }, { config, context }) {
  const messages = Array.isArray(body.messages) ? body.messages.map(messageWithoutBinaryData) : undefined;
  const stripped = messages !== undefined && messages.some((m, i) => m !== body.messages[i]);
  return {
    payload: { dialect, model, stream, body: stripped ? { ...body, messages } : body, truncated: converted || stripped },
    config,
    ...(context !== undefined ? { context } : {}),
  };
}

/**
 * The gateway then calls no target.
 * @param {Dialect} format
 * @param {string} text
 */
export function httpBlock(format, text) {
  const { statusCode, headers, body } = ERROR_FORMATS[format];
  return {
    interceptorOutputVersion: '1.0',
    http: {
      transformedGatewayResponse: {
        statusCode,
        contentType: 'application/json',
        ...(headers ? { headers } : {}),
        body: Buffer.from(JSON.stringify(body(text))).toString('base64'),
      },
    },
  };
}

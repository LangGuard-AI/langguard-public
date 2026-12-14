/**
 * Converts Amazon Bedrock request bodies that are not Anthropic bodies into the OpenAI chat format, so LangGuard can
 * check a call to any Amazon Bedrock model. The Converse API is the same for each model. InvokeModel bodies differ by
 * model provider, so the function reads the shape of the body. A body, a content block or a role that it does not know
 * goes to LangGuard as raw JSON in one user message, so LangGuard sees each character of the request.
 */

export const BINARY_PLACEHOLDER = '[binary content removed by LangGuard]';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const CONVERSE_BLOCK_KEYS = ['text', 'image', 'document', 'video', 'toolUse', 'toolResult', 'guardContent', 'cachePoint', 'reasoningContent'];

class Unsupported extends Error {}
const fail = (reason) => {
  throw new Unsupported(reason);
};

/** A Converse content block has no `type` and one of the Converse keys. */
const isConverseBlock = (block) => isObject(block) && !('type' in block) && CONVERSE_BLOCK_KEYS.some((k) => k in block);
const hasConverseContent = (messages) =>
  messages.some((m) => isObject(m) && Array.isArray(m.content) && m.content.some(isConverseBlock));

function mediaPart(kind, media, state) {
  if (!isObject(media) || !isObject(media.source)) fail(`${kind} block has no source`);
  const { source } = media;
  if (kind === 'document' && typeof source.text === 'string') return { type: 'text', text: source.text };
  if (kind === 'document' && Array.isArray(source.content)) {
    return { type: 'text', text: source.content.map((c) => (isObject(c) && typeof c.text === 'string' ? c.text : fail('document content is not text'))).join('\n') };
  }
  let url;
  if (typeof source.bytes === 'string') {
    url = BINARY_PLACEHOLDER;
    state.truncated = true;
  } else if (isObject(source.s3Location) && typeof source.s3Location.uri === 'string') {
    url = source.s3Location.uri;
  } else {
    fail(`${kind} block has no bytes or s3Location`);
  }
  if (kind === 'image') return { type: 'image_url', image_url: { url } };
  return { type: 'file', file: { ...(typeof media.name === 'string' ? { filename: media.name } : {}), file_data: url } };
}

function guardText(guard) {
  if (isObject(guard?.text) && typeof guard.text.text === 'string') return guard.text.text;
  fail('guardContent block has no text');
}

/** Tool result content becomes one string, because an OpenAI tool message has text content. */
function toolResultText(content, state) {
  if (!Array.isArray(content)) fail('toolResult has no content array');
  return content
    .map((c) => {
      if (!isObject(c)) fail('toolResult content is not an object');
      if (typeof c.text === 'string') return c.text;
      if ('json' in c) return JSON.stringify(c.json);
      if ('image' in c || 'document' in c || 'video' in c) {
        state.truncated = true;
        return BINARY_PLACEHOLDER;
      }
      return fail('toolResult content block is not known');
    })
    .join('\n');
}

function converseMessages(messages, state) {
  const out = [];
  for (const message of messages) {
    if (!isObject(message) || (message.role !== 'user' && message.role !== 'assistant')) fail('message role is not user or assistant');
    if (typeof message.content === 'string') {
      out.push({ role: message.role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) fail('message content is not an array');
    const parts = [];
    const toolCalls = [];
    const toolMessages = [];
    for (const block of message.content) {
      if (!isObject(block)) fail('content block is not an object');
      if (typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
      else if ('image' in block) parts.push(mediaPart('image', block.image, state));
      else if ('document' in block) parts.push(mediaPart('document', block.document, state));
      else if ('video' in block) parts.push(mediaPart('video', block.video, state));
      else if ('guardContent' in block) parts.push({ type: 'text', text: guardText(block.guardContent) });
      else if ('toolUse' in block) {
        const { toolUseId, name, input } = isObject(block.toolUse) ? block.toolUse : fail('toolUse is not an object');
        if (typeof name !== 'string') fail('toolUse has no name');
        toolCalls.push({ id: String(toolUseId ?? ''), type: 'function', function: { name, arguments: JSON.stringify(input ?? {}) } });
      } else if ('toolResult' in block) {
        const result = isObject(block.toolResult) ? block.toolResult : fail('toolResult is not an object');
        toolMessages.push({ role: 'tool', tool_call_id: String(result.toolUseId ?? ''), content: toolResultText(result.content, state) });
      } else if ('cachePoint' in block || 'reasoningContent' in block) {
        // A cache point has no content. Reasoning is the model's earlier output, not input to check.
      } else {
        fail('content block is not known');
      }
    }
    out.push(...toolMessages);
    if (parts.length > 0 || toolCalls.length > 0) {
      out.push({ role: message.role, content: parts.length > 0 ? parts : null, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) });
    }
  }
  return out;
}

function systemMessage(system) {
  if (system === undefined) return [];
  if (typeof system === 'string') return [{ role: 'system', content: system }];
  if (!Array.isArray(system)) fail('system is not a string or an array');
  const text = system
    .map((s) => {
      if (!isObject(s)) fail('system block is not an object');
      if (typeof s.text === 'string') return s.text;
      if ('guardContent' in s) return guardText(s.guardContent);
      if ('cachePoint' in s) return undefined;
      return fail('system block is not known');
    })
    .filter((t) => t !== undefined);
  return text.length > 0 ? [{ role: 'system', content: text.join('\n') }] : [];
}

function converseTools(toolConfig) {
  if (toolConfig === undefined) return undefined;
  if (!isObject(toolConfig) || !Array.isArray(toolConfig.tools)) fail('toolConfig has no tools array');
  return toolConfig.tools
    .filter((t) => !(isObject(t) && 'cachePoint' in t))
    .map((t) => {
      const spec = isObject(t) && isObject(t.toolSpec) ? t.toolSpec : fail('tool has no toolSpec');
      if (typeof spec.name !== 'string') fail('toolSpec has no name');
      return {
        type: 'function',
        function: {
          name: spec.name,
          ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
          ...(isObject(spec.inputSchema) && 'json' in spec.inputSchema ? { parameters: spec.inputSchema.json } : {}),
        },
      };
    });
}

/** Converse API, and Amazon Nova InvokeModel bodies, which use the Converse message shape. */
function fromConverse(body, state) {
  if (!Array.isArray(body.messages)) fail('body has no messages array');
  const tools = converseTools(body.toolConfig);
  return { messages: [...systemMessage(body.system), ...converseMessages(body.messages, state)], ...(tools?.length ? { tools } : {}) };
}

const COHERE_ROLES = { USER: 'user', CHATBOT: 'assistant', SYSTEM: 'system' };

/** InvokeModel bodies of the other model providers. */
function fromInvoke(body, state) {
  if (Array.isArray(body.messages)) {
    if (hasConverseContent(body.messages)) return fromConverse(body, state);
    // Mistral chat, AI21 Jamba, DeepSeek and OpenAI models on Amazon Bedrock take OpenAI chat messages.
    const tools = Array.isArray(body.tools) ? body.tools : undefined;
    return { messages: body.messages, ...(tools ? { tools } : {}) };
  }
  if (typeof body.inputText === 'string') return { messages: [{ role: 'user', content: body.inputText }] }; // Amazon Titan
  if (typeof body.message === 'string') {
    // Cohere Command R
    const history = body.chat_history ?? [];
    if (!Array.isArray(history)) fail('chat_history is not an array');
    return {
      messages: [
        ...(typeof body.preamble === 'string' ? [{ role: 'system', content: body.preamble }] : []),
        ...history.map((h) => {
          const role = isObject(h) ? COHERE_ROLES[h.role] : undefined;
          if (!role || typeof h.message !== 'string') fail('chat_history entry is not known');
          return { role, content: h.message };
        }),
        { role: 'user', content: body.message },
      ],
    };
  }
  if (typeof body.prompt === 'string') return { messages: [{ role: 'user', content: body.prompt }] }; // Meta Llama, Mistral, Cohere Command, DeepSeek
  return fail('body shape of this model is not known');
}

/**
 * @param {'bedrock_converse' | 'bedrock_invoke'} dialect
 * @param {string} model
 * @param {boolean} stream
 * @param {Record<string, unknown>} body
 * @returns {{ body: Record<string, unknown>, truncated: boolean, rawFallback?: string }}
 */
export function toOpenAIChat(dialect, model, stream, body) {
  const state = { truncated: false };
  try {
    const converted = dialect === 'bedrock_converse' ? fromConverse(body, state) : fromInvoke(body, state);
    return { body: { model, stream, ...converted }, truncated: state.truncated };
  } catch (error) {
    if (!(error instanceof Unsupported)) throw error;
    // Binary data stays in the raw JSON: no generic test tells base64 data from text that the model reads.
    return { body: { model, stream, messages: [{ role: 'user', content: JSON.stringify(body) }] }, truncated: false, rawFallback: error.message };
  }
}

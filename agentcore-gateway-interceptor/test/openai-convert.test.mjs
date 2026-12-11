import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createHandler } from '../src/interceptor.mjs';
import { BINARY_PLACEHOLDER, toOpenAIChat } from '../src/openai-convert.mjs';
import { API_KEY, ENV, TRACEPARENT, fakeFetch, invokeResult, json } from './helpers.mjs';

const PROMPT = 'Summarize the refund policy for order ORD-10024';
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64');

function setup(respond = () => json(invokeResult({ valid: true }))) {
  const { fetch, calls } = fakeFetch(respond);
  const lines = [];
  const handler = createHandler({ fetch, getApiKey: async () => API_KEY, env: ENV, log: (l) => lines.push(l) });
  return { handler, calls, logged: () => JSON.parse(lines[0]) };
}

const event = (path, body) => ({
  interceptorInputVersion: '1.0',
  http: { gatewayRequest: { path, httpMethod: 'POST', headers: { 'Content-Type': 'application/json', traceparent: TRACEPARENT }, body: b64(body) } },
});

describe('non-Anthropic Amazon Bedrock models go to LangGuard in the OpenAI chat format', () => {
  const cases = [
    {
      name: 'Converse (Amazon Nova)',
      path: '/inference/model/us.amazon.nova-pro-v1%3A0/converse',
      model: 'us.amazon.nova-pro-v1:0',
      stream: false,
      body: { system: [{ text: 'Be brief.' }], messages: [{ role: 'user', content: [{ text: PROMPT }] }], inferenceConfig: { maxTokens: 10 } },
      messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: [{ type: 'text', text: PROMPT }] }],
    },
    {
      name: 'ConverseStream (Meta Llama)',
      path: '/inference/model/meta.llama3-70b-instruct-v1%3A0/converse-stream',
      model: 'meta.llama3-70b-instruct-v1:0',
      stream: true,
      body: { messages: [{ role: 'user', content: [{ text: PROMPT }] }] },
      messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }] }],
    },
    {
      name: 'InvokeModel, Amazon Nova body',
      path: '/inference/model/amazon.nova-lite-v1%3A0/invoke',
      model: 'amazon.nova-lite-v1:0',
      stream: false,
      body: { schemaVersion: 'messages-v1', messages: [{ role: 'user', content: [{ text: PROMPT }] }] },
      messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }] }],
    },
    {
      name: 'InvokeModel, Amazon Titan body',
      path: '/inference/model/amazon.titan-text-express-v1/invoke',
      model: 'amazon.titan-text-express-v1',
      stream: false,
      body: { inputText: PROMPT, textGenerationConfig: { maxTokenCount: 10 } },
      messages: [{ role: 'user', content: PROMPT }],
    },
    {
      name: 'InvokeModel with a stream, Meta Llama body',
      path: '/inference/model/meta.llama3-8b-instruct-v1%3A0/invoke-with-response-stream',
      model: 'meta.llama3-8b-instruct-v1:0',
      stream: true,
      body: { prompt: PROMPT, max_gen_len: 10 },
      messages: [{ role: 'user', content: PROMPT }],
    },
    {
      name: 'InvokeModel, Mistral chat body',
      path: '/inference/model/mistral.mistral-large-2407-v1%3A0/invoke',
      model: 'mistral.mistral-large-2407-v1:0',
      stream: false,
      body: { messages: [{ role: 'user', content: PROMPT }], max_tokens: 10 },
      messages: [{ role: 'user', content: PROMPT }],
    },
    {
      name: 'InvokeModel, Cohere Command R body',
      path: '/inference/model/cohere.command-r-v1%3A0/invoke',
      model: 'cohere.command-r-v1:0',
      stream: false,
      body: { preamble: 'Be brief.', chat_history: [{ role: 'USER', message: 'Hi' }, { role: 'CHATBOT', message: 'Hello' }], message: PROMPT },
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: PROMPT },
      ],
    },
  ];

  for (const { name, path, model, stream, body, messages } of cases) {
    it(name, async () => {
      const { handler, calls, logged } = setup();
      assert.deepEqual(await handler(event(path, body)), { interceptorOutputVersion: '1.0', http: {} });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body.params.payload, { dialect: 'openai_chat', model, stream, body: { model, stream, messages }, truncated: false });
      assert.equal(logged().sentAs, 'openai_chat');
    });
  }

  it('a block keeps the Amazon Bedrock error format', async () => {
    const { handler } = setup(() => json(invokeResult({ valid: false, messages: [{ severity: 'error', message: 'Prompt has PII.' }] })));
    const output = await handler(event('/inference/model/us.amazon.nova-pro-v1%3A0/converse', cases[0].body));
    const { statusCode, headers, body } = output.http.transformedGatewayResponse;
    assert.equal(statusCode, 451);
    assert.equal(headers['x-amzn-ErrorType'], 'AccessDeniedException');
    assert.deepEqual(JSON.parse(Buffer.from(body, 'base64').toString('utf8')), { message: 'Blocked by LangGuard: Prompt has PII.' });
  });

  it('an Anthropic InvokeModel body still goes as bedrock_invoke', async () => {
    const { handler, calls } = setup();
    const body = { anthropic_version: 'bedrock-2023-05-31', max_tokens: 10, messages: [{ role: 'user', content: PROMPT }] };
    await handler(event('/inference/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/invoke', body));
    assert.equal(calls[0].body.params.payload.dialect, 'bedrock_invoke');
  });
});

describe('toOpenAIChat', () => {
  it('converts tool use, tool results and tools of a Converse body', () => {
    const result = toOpenAIChat('bedrock_converse', 'm', false, {
      messages: [
        { role: 'user', content: [{ text: 'Weather?' }] },
        { role: 'assistant', content: [{ toolUse: { toolUseId: 't1', name: 'weather', input: { city: 'Fredericton' } } }] },
        { role: 'user', content: [{ toolResult: { toolUseId: 't1', content: [{ json: { temp: 3 } }, { text: 'cloudy' }] } }] },
      ],
      toolConfig: { tools: [{ toolSpec: { name: 'weather', description: 'Get weather', inputSchema: { json: { type: 'object' } } } }] },
    });
    assert.deepEqual(result, {
      truncated: false,
      body: {
        model: 'm',
        stream: false,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Weather?' }] },
          { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'weather', arguments: '{"city":"Fredericton"}' } }] },
          { role: 'tool', tool_call_id: 't1', content: '{"temp":3}\ncloudy' },
        ],
        tools: [{ type: 'function', function: { name: 'weather', description: 'Get weather', parameters: { type: 'object' } } }],
      },
    });
  });

  it('replaces image and document bytes and sets truncated', () => {
    const result = toOpenAIChat('bedrock_converse', 'm', false, {
      messages: [{
        role: 'user',
        content: [
          { image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } },
          { document: { format: 'pdf', name: 'policy', source: { bytes: 'JVBERi0=' } } },
          { text: PROMPT },
        ],
      }],
    });
    assert.equal(result.truncated, true);
    assert.deepEqual(result.body.messages[0].content, [
      { type: 'image_url', image_url: { url: BINARY_PLACEHOLDER } },
      { type: 'file', file: { filename: 'policy', file_data: BINARY_PLACEHOLDER } },
      { type: 'text', text: PROMPT },
    ]);
  });

  for (const [name, body] of [
    ['a content block that is not known', { messages: [{ role: 'user', content: [{ newBlock: {} }] }] }],
    ['a message role that is not known', { messages: [{ role: 'system', content: [{ text: PROMPT }] }] }],
    ['no messages', { prompt: PROMPT }],
  ]) {
    it(`sends a Converse body with ${name} as raw JSON`, () => {
      const result = toOpenAIChat('bedrock_converse', 'm', true, body);
      assert.equal(typeof result.rawFallback, 'string');
      assert.equal(result.truncated, false);
      assert.deepEqual(result.body, { model: 'm', stream: true, messages: [{ role: 'user', content: JSON.stringify(body) }] });
    });
  }
});

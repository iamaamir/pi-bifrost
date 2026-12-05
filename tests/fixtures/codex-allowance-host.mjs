import assert from 'node:assert/strict';
import { WebSocket, WebSocketServer } from 'ws';

function codexEvents(text, id) {
  const item = { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  return [
    { type: 'response.created', response: { id, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105, input_tokens_details: { cached_tokens: 0 } } } },
  ];
}

export function codexSse(res, text, id) {
  res.end(codexEvents(text, id).map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
}

/** Test-only loopback redirection; Pi still creates and consumes actual WebSocket frames. */
export function attachCodexSocketFixture(server, localOrigin, onGeneration) {
  const path = '/backend-api/codex/responses';
  const sockets = new WebSocketServer({ server, path, maxPayload: 1_048_576 });
  const requests = [];
  sockets.on('connection', (socket, request) => {
    socket.on('message', data => {
      const body = JSON.parse(data.toString());
      assert.equal(body.type, 'response.create');
      requests.push({ model: body.model, account: request.headers['chatgpt-account-id'],
        authorization: request.headers.authorization });
      onGeneration(path);
      for (const event of codexEvents('fixture websocket answer', 'ws_' + requests.length)) {
        socket.send(JSON.stringify(event));
      }
    });
  });
  const original = globalThis.WebSocket;
  globalThis.WebSocket = class LoopbackWebSocket extends WebSocket {
    constructor(address, options) {
      const url = new URL(address);
      assert.equal(url.origin, 'wss://chatgpt.com');
      assert.equal(url.pathname, path);
      super(localOrigin.replace(/^http:/, 'ws:') + url.pathname + url.search, options);
    }
  };
  return { requests, async close() {
    globalThis.WebSocket = original;
    for (const socket of sockets.clients) socket.terminate();
    await new Promise(resolve => sockets.close(resolve));
  } };
}

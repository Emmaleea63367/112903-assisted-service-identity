import { createServer } from 'node:http';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

function send(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function json(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16384) throw new Error('请求太大');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts));
}

function signed(issuer, record, privateKey) {
  const payload = Buffer.from(JSON.stringify({ issuer, ...record })).toString('base64url');
  const signature = sign(null, Buffer.from(payload, 'ascii'), privateKey).toString('base64url');
  return { issuer, payload, signature };
}

export async function openFeeds(port = 0) {
  const dir = new URL('../data/', import.meta.url);
  const index = JSON.parse(await readFile(new URL('index.json', dir), 'utf8'));
  const sources = new Map();
  for (const { id, actions = [] } of index) {
    const data = JSON.parse(await readFile(new URL(id + '.json', dir), 'utf8'));
    const { privateKey: key } = generateKeyPairSync('ed25519');
    sources.set(id, {
      actions,
      key,
      records: data.records,
      publicKey: createPublicKey(key).export({ format: 'jwk' }),
    });
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/health') {
      send(response, 200, { status: 'ok' });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/sources') {
      send(response, 200, index);
      return;
    }
    const [root, id, resource, recordId, extra] = url.pathname.split('/').slice(1);
    const source = sources.get(id);
    if (root !== 'sources' || !source || extra || !resource) {
      send(response, 404, { error: '没有此资料接口' });
      return;
    }
    if (request.method === 'GET' && resource === 'key' && !recordId) {
      send(response, 200, source.publicKey);
    } else if (request.method === 'GET' && resource === 'records') {
      const reference = recordId && decodeURIComponent(recordId);
      const records = source.records.filter(record => !reference || record.id === reference);
      if (reference && !records.length) send(response, 404, { error: '没有找到该记录' });
      else send(response, 200, records.map(record => signed(id, record, source.key)));
    } else if (request.method === 'POST' && resource === 'proof' && !recordId && source.actions.includes('proof')) {
      try {
        const { challenge, context } = await json(request);
        if (typeof challenge !== 'string' || typeof context !== 'string' || !challenge || !context) {
          send(response, 400, { error: '需要挑战和业务上下文' });
          return;
        }
        const record = { challenge, context };
        if (typeof source.records[0]?.userVerified === 'boolean') record.userVerified = source.records[0].userVerified;
        send(response, 200, signed(id, record, source.key));
      } catch {
        send(response, 400, { error: '无法识别请求' });
      }
    } else {
      send(response, 404, { error: '没有此资料接口' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await openFeeds(Number(process.env.LAB_PORT ?? process.env.PORT ?? 4190));
  console.log(`合成资料服务就绪 http://127.0.0.1:${server.address().port}`);
}

import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';

const hosted = process.env.RENDER === 'true' || Boolean(process.env.OPPORTUNITY_ORIGIN);
const host = hosted ? '0.0.0.0' : '127.0.0.1';
const port = Number(hosted ? process.env.PORT || 10000 : process.env.OPPORTUNITY_PORT || 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a port from 1 to 65535.');
const publicUrl = process.env.OPPORTUNITY_ORIGIN || process.env.RENDER_EXTERNAL_URL;
if (hosted && !publicUrl) throw new Error('Set the public HTTPS origin before starting the hosted site.');
const site = new URL(hosted ? publicUrl : `http://${host}:${port}`);
if (hosted && (site.protocol !== 'https:' || site.pathname !== '/' || site.search || site.hash ||
    site.username || site.password)) throw new Error('The public URL must be a bare HTTPS origin.');
const origin = site.origin;

const packedHtml = new URL('./public/index.html', import.meta.url);
const siteHtml = existsSync(packedHtml) ? readFileSync(packedHtml) : null;
if (hosted && !siteHtml) throw new Error('The hosted site needs public/index.html.');
const databaseUrl = process.env.DATABASE_URL;
if (hosted && !databaseUrl) throw new Error('Set DATABASE_URL before starting the hosted site.');

// Serve the same app and authentication routes as the hosted version.
await import('./worker/build.mjs');
const { default: app } = await import('./dist/server/index.js');
async function openDatabase() {
  if (hosted) {
    const { openPostgres } = await import('./database/postgres.mjs');
    return openPostgres(databaseUrl);
  }
  const { openSqlite } = await import('./database/sqlite.mjs');
  return openSqlite(process.env.OPPORTUNITY_DATA_DIR);
}
const DB = await openDatabase();

const server = createServer(async (request, response) => {
  if (!request.url?.startsWith('/')) {
    response.writeHead(400).end('Invalid URL.');
    return;
  }
  const url = new URL(origin + request.url);
  const read = request.method === 'GET' || request.method === 'HEAD';
  if (read && url.pathname === '/healthz') {
    response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    response.end(request.method === 'HEAD' ? undefined : 'ok');
    return;
  }
  if (request.headers.host !== site.host) {
    response.writeHead(403).end('Open ' + origin + ' directly.');
    return;
  }
  if (siteHtml && (url.pathname === '/' || url.pathname === '/index.html')) {
    if (!read) {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': siteHtml.length,
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY'
    });
    response.end(request.method === 'HEAD' ? undefined : siteHtml);
    return;
  }
  try {
    const options = { method: request.method, headers: request.headers };
    if (!read) {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 32768) {
          response.writeHead(413).end('Request is too large.');
          return;
        }
        chunks.push(chunk);
      }
      if (size) options.body = Buffer.concat(chunks);
    }
    // Render terminates TLS at its edge and supplies the client address.
    const edgeIp = process.env.RENDER === 'true' ? [
      request.headers['cf-connecting-ip'],
      request.headers['x-forwarded-for']?.split(',').at(-1)?.trim()
    ].find(value => typeof value === 'string' && isIP(value)) : undefined;
    const clientIp = edgeIp || request.socket.remoteAddress;
    const result = await app.fetch(new Request(url, options), {
      DB,
      CLIENT_IP: clientIp,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      RESET_FROM_EMAIL: process.env.RESET_FROM_EMAIL
    }, {
      waitUntil(task) { task.catch(error => console.error(error.message)); }
    });
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(request.method === 'HEAD' ? undefined : Buffer.from(await result.arrayBuffer()));
  } catch (error) {
    console.error(error.message);
    if (!response.headersSent) response.writeHead(500);
    response.end('The server could not handle this request.');
  }
});

server.on('error', async error => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${port} is already in use. Close the other local server or set OPPORTUNITY_PORT to another port.`
    : error.message);
  process.exitCode = 1;
  await closeDatabase();
});
server.listen(port, host, () => {
  console.log('Open ' + origin + ' in your browser. Press Ctrl+C to stop.');
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(closeDatabase));
}

async function closeDatabase() {
  try { await DB.close(); }
  catch { console.error('The database connection could not close cleanly.'); }
}

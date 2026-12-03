import http from 'node:http';
import https from 'node:https';
import { createProxyServer } from 'http-proxy-3';

try {
  process.loadEnvFile();
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}

const PORT = Number(process.env.PORT);
const TARGET = process.env.TARGET;

if (!PORT || !TARGET) {
  console.error('PORT and TARGET must be set in .env');
  process.exit(1);
}

// Keep-alive HTTP/1.1 connections to the upstream
// (nginx: proxy_http_version 1.1 + proxy_set_header Connection "").
// Without an agent, http-proxy-3 forces "Connection: close" on every request.
const agent = new URL(TARGET).protocol === 'https:'
  ? new https.Agent({ keepAlive: true })
  : new http.Agent({ keepAlive: true });

const proxy = createProxyServer({
  target: TARGET,
  // Rewrites Host to the target's host (nginx: proxy_set_header Host ...).
  // SNI is sent automatically from the target hostname (nginx: proxy_ssl_server_name on).
  changeOrigin: true,
  agent,
});

// Responses are piped straight through as chunks arrive, so SSE streams
// are not buffered (nginx: proxy_buffering off; proxy_cache off).
// Disable Nagle so small SSE events are sent to the client without delay.
proxy.on('proxyRes', (proxyRes, req, res) => {
  res.socket?.setNoDelay(true);

  const stats = res.locals;
  if (!stats) return;
  stats.ttfb = performance.now() - stats.start;
  // Bytes as received from upstream (compressed size if the body is encoded).
  proxyRes.on('data', (chunk) => { stats.resBytes += chunk.length; });
});

proxy.on('error', (err, req, res) => {
  console.error(`Proxy error for ${req.method} ${req.url}:`, err.message);
  if (res && res.writeHead && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad Gateway');
  } else if (res && res.destroy) {
    res.destroy();
  }
});

function formatBytes(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

// One line per request, written when the response ends or the client disconnects.
// Headers are deliberately not logged: they carry API keys.
function logRequests(req, res) {
  const stats = { start: performance.now(), ttfb: null, reqBytes: 0, resBytes: 0 };
  res.locals = stats;
  const timestamp = new Date().toISOString();

  req.on('data', (chunk) => { stats.reqBytes += chunk.length; });

  res.on('close', () => {
    const duration = Math.round(performance.now() - stats.start);
    const ttfb = stats.ttfb === null ? '-' : `${Math.round(stats.ttfb)}ms`;
    const status = res.headersSent ? res.statusCode : '-';
    const aborted = res.writableFinished ? '' : ' (aborted)';
    console.log(
      `${timestamp} ${req.method} ${req.url} ${status} ` +
      `${duration}ms ttfb=${ttfb} req=${formatBytes(stats.reqBytes)} res=${formatBytes(stats.resBytes)}${aborted}`,
    );
  });
}

const server = http.createServer((req, res) => {
  logRequests(req, res);
  // Don't pass the client's Connection header upstream (nginx: proxy_set_header Connection "").
  // Done here, not in a proxyReq handler: by then a streamed body may already have sent the headers.
  delete req.headers.connection;
  proxy.web(req, res);
});

server.listen(PORT, () => {
  console.log(`Reverse proxy listening on http://localhost:${PORT} -> ${TARGET}`);
});

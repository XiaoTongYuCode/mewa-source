// Local-only SMTP fixture on the smoke test's internal Docker network. No delivery outside it.
import { createServer as tcpServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
let latest;
tcpServer(socket => {
  socket.write('220 smoke SMTP ready\r\n');
  let buffer = '', data = false, content = [], recipient = '';
  socket.on('data', chunk => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      if (data) {
        if (line !== '.') { content.push(line); continue; }
        const match = content.join('\r\n').replace(/=\r\n/g, '').match(/>([0-9]{6})<\/p>/);
        latest = { email: recipient, code: match?.[1] };
        data = false; socket.write('250 queued\r\n'); continue;
      }
      if (/^EHLO|^HELO/i.test(line)) socket.write('250-smoke\r\n250 AUTH PLAIN\r\n');
      else if (/^AUTH PLAIN/i.test(line)) socket.write('235 authenticated\r\n');
      else if (/^MAIL FROM/i.test(line)) socket.write('250 sender ok\r\n');
      else if (/^RCPT TO:/i.test(line)) {
        recipient = line.match(/<([^>]+)>/)?.[1] ?? '';
        // Ordinary user-auth mail intentionally fails to retain safe-failure coverage.
        socket.write(recipient === 'admin@example.test' ? '250 recipient ok\r\n' : '550 fixture rejects recipient\r\n');
      } else if (/^DATA$/i.test(line)) { data = true; content = []; socket.write('354 send data\r\n'); }
      else if (/^QUIT$/i.test(line)) socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    }
  });
  socket.on('error', () => {});
}).listen(2525, '0.0.0.0');
httpServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(latest ?? {})); }).listen(8025, '0.0.0.0');

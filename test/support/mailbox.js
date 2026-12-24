// test/support/mailbox.js
//
// A mail server on this machine for tests: it delivers nothing, and keeps who
// was written to and what was said. Point SMTP_HOST at 127.0.0.1 and SMTP_PORT
// at the port open() returns.

import net from 'node:net';
import readline from 'node:readline';

// Quoted-printable, as nodemailer writes text with characters like ₵ or ×.
const decode = (raw) => Buffer.from(
  raw.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_all, hex) => String.fromCharCode(parseInt(hex, 16))),
  'latin1',
).toString('utf8');

export function mailbox() {
  const mail = {
    sentTo: [],      // one address per message
    messages: [],    // { to, subject, body }, as they arrive
    accepted: [],    // the same, once it has said yes to them
    refuse: false,   // turns every message away
    onMessage: null, // called with each message before it's accepted; false turns it away
    reset() { Object.assign(mail, { sentTo: [], messages: [], accepted: [], refuse: false, onMessage: null }); },
    to: (address) => mail.messages.filter((m) => m.to === address),
  };

  const server = net.createServer((socket) => {
    let to = null;
    let lines = null;
    const say = (line) => socket.write(`${line}\r\n`);
    say('220 stand-in');
    readline.createInterface({ input: socket }).on('line', async (line) => {
      if (lines) {
        // A dot at the start of a line arrives doubled.
        if (line !== '.') return void lines.push(line.replace(/^\.\./, '.'));
        const message = { to, subject: lines.find((l) => l.startsWith('Subject: '))?.slice(9), body: decode(lines.join('\n')) };
        lines = null;
        mail.sentTo.push(to);
        mail.messages.push(message);
        if (await mail.onMessage?.(message) === false) return void say('451 try again later');
        // Slow enough for two runs to overlap.
        setTimeout(() => { mail.accepted.push(message); say('250 accepted'); }, 50);
      } else if (/^RCPT TO:/i.test(line)) {
        to = line.match(/<(.+)>/)[1];
        say(mail.refuse ? '451 try again later' : '250 ok');
      } else if (/^DATA/i.test(line)) {
        lines = [];
        say('354 go ahead');
      } else if (/^QUIT/i.test(line)) {
        socket.end('221 bye\r\n');
      } else {
        say('250 ok');
      }
    });
  });

  return Object.assign(mail, {
    async open() {
      server.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      return server.address().port;
    },
    close: () => server.close(),
  });
}

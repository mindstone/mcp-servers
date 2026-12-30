import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';
import { beforeAll, expect, it, vi } from 'vitest';
import { createTestClient } from './helpers/mcp-test-client.js';

const host = '127.0.0.1';
const email = 'mailbox@example.test';
const password = 'example-test-password';
let certificate: { key: Buffer; cert: Buffer };

// Trust the fixture certificate in each real client without changing process-wide TLS.
vi.mock(import('imapflow'), async (load) => {
  const { ImapFlow } = await load();
  return { ImapFlow: class extends ImapFlow {
    constructor(options: ConstructorParameters<typeof ImapFlow>[0]) {
      super({ ...options, tls: { ...options.tls, ca: certificate.cert } });
    }
  } };
});

vi.mock(import('nodemailer/lib/smtp-connection'), async (load) => {
  const { default: SMTPConnection } = await load();
  return { default: class extends SMTPConnection {
    constructor(options: ConstructorParameters<typeof SMTPConnection>[0]) {
      super({ ...options, tls: { ...options?.tls, ca: certificate.cert } });
    }
  } };
});

beforeAll(() => {
  const directory = mkdtempSync(join(tmpdir(), 'email-sign-in-'));
  try {
    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=IP:${host}`, '-keyout', key, '-out', cert,
    ], { stdio: 'ignore' });
    certificate = { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function listen(server: Server) {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    // The client may close while negotiating TLS.
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  };
  server.on('connection', track);
  server.listen(0, host);
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    track,
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      sockets.forEach(socket => socket.destroy());
      await closed;
    },
  };
}

function readLines(socket: Socket, handle: (line: string) => void) {
  let pending = '';
  const data = (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    const lines = pending.split('\r\n');
    pending = lines.pop() ?? '';
    lines.forEach(handle);
  };
  socket.on('data', data);
  return () => socket.off('data', data);
}

type ImapMode = 'login' | 'preauth' | 'disabled' | 'busy';

async function imapFixture(mode: ImapMode) {
  const commands: string[] = [];
  let passwordAccepted = false;
  const capabilities = [
    'IMAP4rev1', 'NAMESPACE',
    ...(mode === 'preauth' ? ['AUTH=PLAIN'] : []),
    ...(mode === 'disabled' ? ['LOGINDISABLED'] : []),
  ].join(' ');
  const server = createTlsServer(certificate, (socket) => {
    socket.write(`* ${mode === 'preauth' ? 'PREAUTH' : 'OK'} loopback ready\r\n`);
    readLines(socket, (line) => {
      const [tag, command, user, pass] = line.split(' ');
      switch (command) {
        case 'CAPABILITY':
          commands.push(command);
          if (mode === 'busy') socket.end('* BYE Too many connections\r\n');
          else socket.write(`* CAPABILITY ${capabilities}\r\n${tag} OK capabilities\r\n`);
          break;
        case 'LOGIN':
          commands.push(command);
          passwordAccepted = mode === 'login' && user?.replaceAll('"', '') === email && pass?.replaceAll('"', '') === password;
          socket.write(passwordAccepted ? `${tag} OK signed in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Rejected\r\n`);
          break;
        case 'NAMESPACE':
          commands.push(command);
          socket.write(`* NAMESPACE (("" "/")) NIL NIL\r\n${tag} OK namespace\r\n`);
          break;
        default:
          commands.push('unexpected');
          socket.write(`${tag} BAD unexpected command\r\n`);
      }
    });
  });
  return { ...await listen(server), commands, accepted: () => passwordAccepted };
}

async function smtpFixture(offerTls: boolean) {
  const commands: string[] = [];
  let passwordAccepted = false;
  const secureContext = createSecureContext(certificate);
  const server = createServer();
  const listening = await listen(server);
  server.on('connection', (plain) => {
    const handle = (socket: Socket, encrypted: boolean, upgrade?: () => void) => (line: string) => {
      const [command, method, payload] = line.split(' ');
      switch (command) {
        case 'EHLO':
          commands.push(encrypted ? 'TLS EHLO' : 'EHLO');
          socket.write(offerTls && !encrypted
            ? '250-loopback\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n'
            : '250-loopback\r\n250 AUTH PLAIN\r\n');
          break;
        case 'STARTTLS':
          commands.push(command);
          upgrade?.();
          break;
        case 'AUTH':
          commands.push(encrypted ? 'TLS AUTH' : 'AUTH');
          passwordAccepted = encrypted && method === 'PLAIN'
            && Buffer.from(payload ?? '', 'base64').toString('utf8') === `\0${email}\0${password}`;
          socket.write(passwordAccepted ? '235 2.7.0 Signed in\r\n' : '535 5.7.8 Rejected\r\n');
          break;
        default:
          commands.push('unexpected');
          socket.write('500 Unexpected command\r\n');
      }
    };
    const stopReading = readLines(plain, handle(plain, false, () => {
      if (!offerTls) {
        plain.write('454 TLS unavailable\r\n');
        return;
      }
      stopReading();
      plain.write('220 Begin TLS\r\n');
      const secure = new TLSSocket(plain, { isServer: true, secureContext });
      listening.track(secure);
      readLines(secure, handle(secure, true));
    }));
    plain.write('220 loopback ready\r\n');
  });
  return { ...listening, commands, accepted: () => passwordAccepted };
}

it.each([
  ['login', { status: 'verified' }],
  ['preauth', { status: 'unverified', reason: 'authentication_unavailable' }],
  ['disabled', { status: 'unverified', reason: 'authentication_unavailable' }],
  ['busy', { status: 'unverified', reason: 'busy' }],
] as const)('checks SMTP STARTTLS and IMAP %s using the real libraries', async (mode, expectedRead) => {
  const imap = await imapFixture(mode);
  try {
    const smtp = await smtpFixture(true);
    try {
      const client = await createTestClient();
      const { initClients, cleanupClients } = await import('../src/tools/index.js');
      try {
        await initClients({ email, password, provider: 'custom', imapHost: host, smtpHost: host, imapPort: imap.port, smtpPort: smtp.port });
        const { json, isError } = await client.callTool('email_check_sign_in', {});
        expect(isError).toBeFalsy();
        expect(json).toMatchObject({ checks: [{ id: 'read', ...expectedRead }, { id: 'send', status: 'verified' }] });
        expect(imap.accepted()).toBe(mode === 'login');
        expect(imap.commands.filter(command => command === 'LOGIN')).toHaveLength(mode === 'login' ? 1 : 0);
        expect(imap.commands).not.toContain('unexpected');
        // The entire send probe consists of greeting, TLS negotiation, and AUTH.
        expect(smtp.commands).toEqual(['EHLO', 'STARTTLS', 'TLS EHLO', 'TLS AUTH']);
        expect(smtp.accepted()).toBe(true);
      } finally {
        await cleanupClients();
        await client.close();
      }
    } finally {
      await smtp.close();
    }
  } finally {
    await imap.close();
  }
});

it('keeps the password off a real plaintext SMTP connection that advertises AUTH', async () => {
  const smtp = await smtpFixture(false);
  const { initSmtp, checkSmtpSignIn, cleanup } = await import('../src/smtp-client.js');
  try {
    await initSmtp({ host, port: smtp.port, user: email, pass: password, secure: false, requireTLS: false });
    expect(await checkSmtpSignIn()).toMatchObject({ status: 'unverified', reason: 'tls' });
    expect(smtp.commands).toEqual(['EHLO']);
    expect(smtp.accepted()).toBe(false);
  } finally {
    await cleanup();
    await smtp.close();
  }
});

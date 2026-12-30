import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestClient } from './helpers/mcp-test-client.js';
import { classifyMailSignInError } from '../src/mail-sign-in.js';

const { smtp, imap, createTransport } = vi.hoisted(() => ({
  smtp: { options: vi.fn(), connect: vi.fn(), login: vi.fn(), close: vi.fn(), allowsAuth: true, secure: true },
  imap: { connect: vi.fn(), close: vi.fn(), authCapabilities: new Map<string, boolean>() },
  createTransport: vi.fn(),
}));

vi.mock('imapflow', async () => {
  const { EventEmitter } = await import('node:events');
  return { ImapFlow: class extends EventEmitter {
    authenticated = true;
    authCapabilities = imap.authCapabilities;
    connect = imap.connect;
    close = imap.close;
  } };
});
vi.mock('nodemailer/lib/smtp-connection', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    constructor(options: unknown) {
      super();
      smtp.options(options);
    }
    allowsAuth = smtp.allowsAuth;
    secureConnection = false;
    secure = smtp.secure;
    connect = smtp.connect;
    login = smtp.login;
    close = smtp.close;
  } };
});
vi.mock('nodemailer', () => ({ default: { createTransport } }));

const password = 'example-test-password';
const email = 'mailbox@example.test';
const account = { email, password, provider: 'custom', imapHost: 'imap.example.test', smtpHost: 'smtp.example.test' };

beforeEach(() => {
  vi.resetAllMocks();
  imap.authCapabilities = new Map([['AUTH=PLAIN', true]]);
  imap.connect.mockResolvedValue(undefined);
  smtp.allowsAuth = true;
  smtp.secure = true;
  smtp.connect.mockImplementation(callback => callback(null));
  smtp.login.mockImplementation((_auth, callback) => callback(null));
  vi.stubEnv('EMAIL_IMAP_IMAP_PORT', '');
  vi.stubEnv('EMAIL_IMAP_SMTP_PORT', '');
});

afterEach(() => vi.unstubAllEnvs());

describe('saved email sign-in', () => {
  async function check(smtpPort?: number) {
    const connection = await createTestClient();
    const { initClients, cleanupClients } = await import('../src/tools/index.js');
    try {
      await initClients({ ...account, smtpPort });
      const { json, isError } = await connection.callTool('email_check_sign_in', {});
      expect(isError).toBeFalsy();
      return json;
    } finally {
      await cleanupClients();
      await connection.close();
    }
  }

  it('checks both logins once and closes them without sending mail', async () => {
    expect(await check()).toEqual({ checks: [
      { id: 'read', status: 'verified' },
      { id: 'send', status: 'verified' },
    ] });
    expect(imap.connect).toHaveBeenCalledOnce();
    expect(imap.close).toHaveBeenCalledOnce();
    expect(smtp.options).toHaveBeenCalledWith(expect.objectContaining({ port: 587, requireTLS: true }));
    expect(smtp.connect).toHaveBeenCalledOnce();
    expect(smtp.login).toHaveBeenCalledExactlyOnceWith({ user: email, pass: password }, expect.any(Function));
    expect(smtp.close).toHaveBeenCalledOnce();
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('preserves a read success while reporting why sending failed', async () => {
    smtp.login.mockImplementation((_auth, callback) => callback({
      code: 'EAUTH', responseCode: 535, response: `Credentials refused for ${email} ${password}`,
    }));
    const result = await check();
    expect(result).toEqual({ checks: [
      { id: 'read', status: 'verified' },
      { id: 'send', status: 'failed', reason: 'credentials', message: expect.stringContaining('server rejected the sign-in') },
    ] });
    expect(JSON.stringify(result)).not.toContain(email);
    expect(JSON.stringify(result)).not.toContain(password);
    expect(smtp.close).toHaveBeenCalledOnce();
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('explains a temporary read failure and confirms sending sign-in independently', async () => {
    imap.connect.mockRejectedValue({ authenticationFailed: true, serverResponseCode: 'UNAVAILABLE', message: 'Command failed' });
    expect(await check()).toEqual({ checks: [
      { id: 'read', status: 'unverified', reason: 'busy', message: expect.stringContaining('temporarily busy') },
      { id: 'send', status: 'verified' },
    ] });
    expect(imap.close).toHaveBeenCalledOnce();
  });

  it('does not offer passwords on a plaintext SMTP connection', async () => {
    smtp.secure = false;
    expect(await check(25)).toEqual({ checks: [
      { id: 'read', status: 'verified' },
      { id: 'send', status: 'unverified', reason: 'tls', message: expect.any(String) },
    ] });
    expect(smtp.login).not.toHaveBeenCalled();
  });

  it('requires an actual password challenge even when both servers accept a connection', async () => {
    imap.authCapabilities = new Map([['AUTH=PLAIN', false]]);
    smtp.allowsAuth = false;
    expect(await check(25)).toEqual({ checks: [
      { id: 'read', status: 'unverified', reason: 'authentication_unavailable', message: expect.any(String) },
      { id: 'send', status: 'unverified', reason: 'authentication_unavailable', message: expect.any(String) },
    ] });
    expect(smtp.login).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 'EDNS', originalCode: 'ENOTFOUND' }, 'unverified', 'unreachable'],
    [{ code: 'ESOCKET', originalCode: 'CERT_HAS_EXPIRED' }, 'unverified', 'tls'],
    [{ authenticationFailed: true, responseText: 'Application-specific password required' }, 'failed', 'app_password'],
    [{ code: 'EAUTH', responseCode: 454 }, 'unverified', 'busy'],
    [{ code: 'EAUTH', responseCode: 504, response: '504 5.7.4 Unrecognized authentication type' }, 'unverified', 'authentication_unavailable'],
    [{ message: 'Unexpected close', reason: 'Too many connections' }, 'unverified', 'busy'],
    [{ authenticationFailed: true, serverResponseCode: 'SERVERBUG' }, 'unverified', 'server_refused'],
    [{ authenticationFailed: true, responseStatus: 'BAD' }, 'unverified', 'server_refused'],
    [{ authenticationFailed: true, responseText: 'Maximum number of simultaneous connections exceeded' }, 'unverified', 'busy'],
    [{ authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED', message: 'Command failed' }, 'failed', 'credentials'],
    [{ code: 'EAUTH', responseCode: 535, response: '535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant.' }, 'failed', 'authentication_disabled'],
  ])('distinguishes rejection from an unverified sign-in (%j)', (error, status, reason) => {
    expect(classifyMailSignInError(error)).toMatchObject({ status, reason });
  });

  it('distinguishes a server with no password authentication from a rejected password', () => {
    expect(classifyMailSignInError({ authenticationFailed: true, message: 'Login is disabled' }))
      .toMatchObject({ status: 'unverified', reason: 'authentication_unavailable' });
  });

  it('uses the standard ports for blank custom settings', async () => {
    const { resolveClientConfig } = await import('../src/tools/index.js');
    expect(resolveClientConfig(account)).toMatchObject({ imapPort: 993, smtpPort: 587 });
  });
});

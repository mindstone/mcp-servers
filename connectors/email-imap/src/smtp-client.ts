import nodemailer from 'nodemailer';
import type { SmtpClientConfig, MailTransporter } from './types.js';
import { failedMailSignIn, runMailSignInProbe, type MailSignInCheck } from './mail-sign-in.js';

let config: SmtpClientConfig | null = null;
let transport: MailTransporter | null = null;

function sameConfig(a: SmtpClientConfig, b: SmtpClientConfig): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.secure === b.secure &&
    a.requireTLS === b.requireTLS &&
    a.user === b.user &&
    a.pass === b.pass
  );
}

/**
 * Initialize SMTP transport with the given configuration.
 * If the config is the same as the current one, this is a no-op.
 */
export async function initSmtp(nextConfig: SmtpClientConfig): Promise<void> {
  if (config && sameConfig(config, nextConfig)) {
    return;
  }

  await cleanup();
  config = { ...nextConfig };
}

function connectionOptions(settings: SmtpClientConfig) {
  return {
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    // Force STARTTLS upgrade for plain-port (587) submission so a hostile
    // DNS / MITM cannot keep the connection in cleartext. Only `false`
    // when `provider: custom` is configured for the plaintext submission
    // port (25) — plaintext is allowed when configured.
    requireTLS: settings.requireTLS ?? !settings.secure,
  };
}

export async function checkSmtpSignIn(): Promise<MailSignInCheck> {
  const saved = config;
  if (!saved) return failedMailSignIn('authentication_unavailable');
  const options = { ...connectionOptions(saved), tls: { rejectUnauthorized: true } };
  return runMailSignInProbe(async () => {
    const { default: SMTPConnection } = await import('nodemailer/lib/smtp-connection');
    return new SMTPConnection(options);
  }, (probe) => new Promise<MailSignInCheck>((resolve, reject) => {
    probe.on('error', reject);
    probe.once('end', () => reject(new Error('Connection closed')));
    probe.connect((error) => {
      if (error) { reject(error); return; }
      // verify() can succeed without AUTH. Only challenge over a secure session
      // that explicitly offers authentication, including an upgraded port 25.
      if (!probe.allowsAuth) { resolve(failedMailSignIn('authentication_unavailable')); return; }
      if (!probe.secure) { resolve(failedMailSignIn('tls')); return; }
      probe.login({ user: saved.user, pass: saved.pass }, (authError) => {
        if (authError) reject(authError);
        else resolve({ status: 'verified' });
      });
    });
  }));
}

/**
 * Get the SMTP transport, creating it lazily if needed.
 */
export async function getTransport(): Promise<MailTransporter> {
  if (transport) {
    return transport;
  }

  if (!config) {
    throw new Error('SMTP client is not initialized');
  }

  const nextTransport = nodemailer.createTransport({
    ...connectionOptions(config),
    auth: { user: config.user, pass: config.pass },
  });

  if (typeof nextTransport.verify === 'function') {
    await nextTransport.verify();
  }

  transport = nextTransport;
  return nextTransport;
}

/**
 * Clean up the SMTP transport.
 */
export async function cleanup(): Promise<void> {
  if (!transport) {
    return;
  }

  try {
    transport.close();
  } finally {
    transport = null;
  }
}

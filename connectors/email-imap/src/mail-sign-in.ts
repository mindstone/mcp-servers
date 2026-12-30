export type MailSignInFailure = 'busy' | 'tls' | 'unreachable' | 'app_password' | 'credentials' | 'authentication_disabled' | 'authentication_unavailable' | 'server_refused';

const messages: Record<MailSignInFailure, string> = {
  busy: 'The server is temporarily busy. Try again shortly.',
  tls: 'The server could not establish a secure connection. Check its address and security settings.',
  unreachable: 'The server could not be reached. Check its address and port.',
  app_password: 'The server requires an app password. Create one in your email account and use it here.',
  credentials: 'The server rejected the sign-in. Check the email address and password.',
  authentication_disabled: 'The server has turned off password sign-in for this account.',
  authentication_unavailable: 'The server did not offer a way to verify the password.',
  server_refused: 'The server refused the connection before sign-in could be confirmed.',
};

export type MailSignInCheck = { status: 'verified' } | { status: 'failed' | 'unverified'; reason: MailSignInFailure; message: string };

export function failedMailSignIn(reason: MailSignInFailure): MailSignInCheck {
  const credentialsRefused = reason === 'credentials' || reason === 'app_password' || reason === 'authentication_disabled';
  return { status: credentialsRefused ? 'failed' : 'unverified', reason, message: messages[reason] };
}

export function classifyMailSignInError(error: unknown): MailSignInCheck {
  const detail = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {};
  const code = typeof detail.code === 'string' ? detail.code : '';
  const originalCode = typeof detail.originalCode === 'string' ? detail.originalCode : '';
  const serverCode = typeof detail.serverResponseCode === 'string' ? detail.serverResponseCode : '';
  const replyCode = typeof detail.responseCode === 'number' ? detail.responseCode : 0;
  const reply = [detail.responseText, detail.response, detail.message, detail.reason].filter(text => typeof text === 'string').join(' ');

  // Some servers reject AUTH with a temporary error. Preserve that distinction
  // before considering the library's generic authentication-failed flag.
  if (detail.tlsFailed === true
    || [code, originalCode].some(value => /^(?:ETLS|ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/.test(value))
    || /certificate|TLS handshake|STARTTLS/i.test(reply)) {
    return failedMailSignIn('tls');
  }
  if ((replyCode >= 400 && replyCode < 500)
    || /^(UNAVAILABLE|TRYLATER|LIMIT|INUSE)$/i.test(serverCode)
    || /temporar(?:y|ily) (?:unavailable|busy)|try again later|(?:too many|maximum number of) (?:simultaneous )?(?:connections|sessions)/i.test(reply)) {
    return failedMailSignIn('busy');
  }
  if ([code, originalCode].some(value => /^(?:ECONNECTION|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/.test(value))
    || /timed? ?out|connection refused|socket closed/i.test(reply)) {
    return failedMailSignIn('unreachable');
  }
  if (/app(?:lication)?[- ](?:specific )?password (?:is )?required|requires? an? app(?:lication)?[- ](?:specific )?password/i.test(reply)) {
    return failedMailSignIn('app_password');
  }
  if (replyCode === 504 || (detail.authenticationFailed === true && detail.message === 'Login is disabled')) {
    return failedMailSignIn('authentication_unavailable');
  }
  if (/\b(?:smtpclientauthentication|password (?:sign-in|authentication)|basic authentication) (?:is )?disabled\b/i.test(reply)) {
    return failedMailSignIn('authentication_disabled');
  }
  if (/^SERVERBUG$/i.test(serverCode) || detail.responseStatus === 'BAD') {
    return failedMailSignIn('server_refused');
  }
  if (detail.authenticationFailed === true || code === 'EAUTH' || replyCode === 535 || /^AUTHENTICATIONFAILED$/i.test(serverCode)) {
    return failedMailSignIn('credentials');
  }
  return failedMailSignIn('server_refused');
}

export async function runMailSignInProbe<T extends { close(): void }>(
  createConnection: () => T | Promise<T>,
  attempt: (probe: T) => Promise<MailSignInCheck>,
): Promise<MailSignInCheck> {
  let probe: T | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let result: MailSignInCheck;
  try {
    probe = await createConnection();
    const timeout = new Promise<MailSignInCheck>((resolve) => {
      // The app also has a deadline for the whole tool call. Give each mail
      // server a shorter budget so a slow server cannot hide the other result.
      deadline = setTimeout(() => resolve(failedMailSignIn('unreachable')), 9_000);
    });
    result = await Promise.race([attempt(probe), timeout]);
  } catch (error) {
    result = classifyMailSignInError(error);
  } finally {
    clearTimeout(deadline);
  }
  try {
    probe?.close();
  } catch (error) {
    if (result.status === 'verified') return classifyMailSignInError(error);
  }
  return result;
}

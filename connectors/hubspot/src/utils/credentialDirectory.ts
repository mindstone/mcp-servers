import fs from 'node:fs';
import { withSingleSyncRetryOnEmfile } from './emfileRetry.js';

const CREDENTIAL_DIR_MODE = 0o700;

export function ensurePrivateCredentialDirectory(directory: string): void {
  withSingleSyncRetryOnEmfile(() => fs.mkdirSync(directory, { recursive: true, mode: CREDENTIAL_DIR_MODE }));
  if (process.platform !== 'win32') {
    withSingleSyncRetryOnEmfile(() => fs.chmodSync(directory, CREDENTIAL_DIR_MODE));
  }
}

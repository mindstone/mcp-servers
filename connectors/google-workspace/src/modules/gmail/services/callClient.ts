import { AsyncLocalStorage } from 'node:async_hooks';
import type { gmail_v1 } from 'googleapis';

// The Gmail client of the account a call is for, held for that call alone: a client stored on a
// shared service would be replaced by the next call, even one for another account, while this
// call still awaits.
const callClient = new AsyncLocalStorage<gmail_v1.Gmail>();

export function runWithGmailClient<T>(client: gmail_v1.Gmail, work: () => Promise<T>): Promise<T> {
  return callClient.run(client, work);
}

export function currentGmailClient(): gmail_v1.Gmail | undefined {
  return callClient.getStore();
}

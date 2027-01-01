import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { getSlackAppIdentity, getSlackClient, getSlackUserClient } from './client.js';
import { wrapUntrusted } from './untrusted-content.js';
import { errorJson } from './utils.js';

/**
 * Who a write goes out as. Every tool that can write as either takes this one
 * argument, and nothing here ever turns one sender into the other.
 */
export const AS_APP = z
  .boolean()
  .optional()
  .describe(
    'Who this goes out as. Leave it out to write as the user: right for anything they ask you to do in Slack. Set true to write as yourself, the assistant, through the connected Slack app: when you answer someone who spoke to you in Slack, or when the user asks for it to come from you. If that sender cannot write there, nothing is sent: tell the user why, and do not switch sender or use a browser unless they ask.',
  );

export interface SlackSender {
  client: WebClient;
  sentAs: 'user' | 'app';
  /** For result notes: "you", or the app's name in its untrusted-content envelope. */
  label: string;
}

const APP_CANNOT_WRITE = new Set(['not_in_channel', 'channel_not_found']);
const NOT_ITS_AUTHOR = new Set([
  'cant_update_message', 'cant_delete_message', 'message_not_found', 'channel_not_found', 'not_in_channel',
]);

export function slackErrorCode(error: unknown): string {
  return (error as { data?: { error?: string } })?.data?.error ?? '';
}

/** Slack keeps apps out of group DMs and of channels they were not added to. */
export async function appCannotWriteJson(code = 'channel_not_found'): Promise<string> {
  const { appName, botUsername } = await getSlackAppIdentity();
  const handle = botUsername ? wrapUntrusted(`@${botUsername}`, 'slack:app-name') : 'its @handle';
  return errorJson({
    code,
    error: `Nothing was sent: ${wrapUntrusted(appName ?? 'the Slack app', 'slack:app-name')} can't write here. Slack only lets an app write in channels it was added to, and never in a group DM.`,
    action_required: `Tell the user. In a channel they can add the app with /invite and ${handle}. Or they can ask you to send it as them. Do not switch sender or use a browser on your own.`,
    next_step: 'tell_user',
  });
}

/** Runs one write as the chosen sender, or says in the result why nothing was sent. */
export async function writeAs(
  asApp: boolean | undefined,
  write: (sender: SlackSender) => Promise<string>,
  /** `sendsNothing`: a refusal is then Slack's own error, never "nothing was sent". */
  options: { forLiteralDelivery?: boolean; sendsNothing?: boolean } = {},
): Promise<string> {
  const client = asApp ? await getSlackClient() : await getSlackUserClient(options);
  if (!client) {
    return errorJson({
      code: options.forLiteralDelivery ? 'sender_unverified' : 'not_authed',
      error: asApp ? 'Writing as the app requires bot authorization.' : 'Writing as you requires user authorization.',
      action_required: 'Reconnect Slack via authenticate_slack_workspace.',
      next_step: 'authenticate_slack_workspace',
    });
  }
  const label = asApp
    ? wrapUntrusted((await getSlackAppIdentity()).appName ?? 'the Slack app', 'slack:app-name')!
    : 'you';
  try {
    return await write({ client, sentAs: asApp ? 'app' : 'user', label });
  } catch (error) {
    if (options.sendsNothing) throw error;
    const code = slackErrorCode(error);
    if (asApp && APP_CANNOT_WRITE.has(code)) return appCannotWriteJson(code);
    if (!asApp && code === 'not_in_channel') {
      return errorJson({
        code,
        error: 'Nothing was sent: the user is not in this channel.',
        action_required: 'Tell the user they need to join the channel in Slack first.',
        next_step: 'tell_user',
      });
    }
    throw error;
  }
}

/**
 * Edits or deletes a message as whoever wrote it. Slack allows only the author,
 * so the message settles the sender and trying the other sign-in cannot make a
 * message appear under a different name.
 */
export async function changeAsAuthor(change: (sender: Omit<SlackSender, 'label'>) => Promise<string>): Promise<string> {
  const userClient = await getSlackUserClient();
  if (!userClient) {
    return errorJson({
      code: 'not_authed',
      error: 'Changing messages requires user authorization.',
      action_required: 'Reconnect Slack via authenticate_slack_workspace.',
      next_step: 'authenticate_slack_workspace',
    });
  }
  try {
    return await change({ client: userClient, sentAs: 'user' });
  } catch (refusal) {
    const appClient = NOT_ITS_AUTHOR.has(slackErrorCode(refusal)) ? await getSlackClient() : null;
    if (!appClient) throw refusal;
    try {
      return await change({ client: appClient, sentAs: 'app' });
    } catch (error) {
      throw NOT_ITS_AUTHOR.has(slackErrorCode(error)) ? refusal : error;
    }
  }
}

export const channelHistoryWatchTriggers = {
  version: 1,
  triggers: [{
    id: 'channel_message',
    title: 'New message in a Slack channel',
    description: 'Runs when a new post appears in the channel, including replies also posted to the channel. You can limit it to posts that contain the text you enter.',
    sentence: 'When a new Slack message arrives in {channel}[ with the keyword “{keyword}”]',
    params: [
      { name: 'channel', label: 'Channel', placeholder: '#project-updates', required: true },
      { name: 'keyword', label: 'Keyword', placeholder: 'Any message', required: false },
    ],
    arguments: { channel: '{channel}', limit: 200, response_format: 'concise' },
    items: ['messages'],
    continuation: ['hasMore'],
    next: { argument: 'latest', newer: 'higher_number' },
    id_field: ['ts_slack'],
    match: [{ field: ['text'], contains: '{keyword}' }],
  }],
};

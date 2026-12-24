export const emailSearchWatchTriggers = {
  version: 1,
  triggers: [{
    id: 'email_subject',
    title: 'New Outlook email by subject',
    description: 'Runs when you receive an email whose subject contains the text you enter, including mail filed by a rule.',
    sentence: 'When a new Outlook email arrives with a subject containing “{subject}”',
    params: [{ name: 'subject', label: 'Subject text', placeholder: 'Project update', required: true }],
    arguments: { subject_contains: '{subject}', immutable_ids: true, top: 100 },
    items: ['emails'],
    continuation: ['hasMore'],
    id_field: ['id'],
  }],
};

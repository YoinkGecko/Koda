import {
  getGmailClient,
  searchEmails,
  getFullEmail,
  sendEmail,
  modifyLabels,
  trashEmail,
  createServerFilter,
} from './gmailClient.js';

const gmail = await getGmailClient();

// Fetch starred messages
const starred = await searchEmails(gmail, { labelIds: ['STARRED'], limit: 10 });
console.log('Starred:', starred);

// Star & mark as read in bulk (up to 1,000 IDs at once)
if (starred.length > 0) {
  await modifyLabels(gmail, [starred[0].id], {
    addLabelIds: ['STARRED'],
    removeLabelIds: ['UNREAD'],
  });
}

// Send an email
await sendEmail(gmail, {
  to: 'kartikeya.anjul@gmail.com',
  subject: 'API Full Access Test',
  text: 'Sent directly from Node.js via Gmail REST API.',
});
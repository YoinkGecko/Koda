import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { authenticate } from '@google-cloud/local-auth';
import { google } from 'googleapis';

const SCOPES = [
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/gmail.settings.basic',
];

const TOKEN_PATH = path.join(process.cwd(), 'token.json');
const CREDENTIALS_PATH = path.join(process.cwd(), 'credentials.json');

 async function getGmailClient() {
  let auth;
  try {
    const content = await fs.readFile(TOKEN_PATH, 'utf-8');
    auth = google.auth.fromJSON(JSON.parse(content));
  } catch {
    auth = await authenticate({ scopes: SCOPES, keyfilePath: CREDENTIALS_PATH });
    if (auth.credentials) {
      const keys = JSON.parse(await fs.readFile(CREDENTIALS_PATH, 'utf-8'));
      const key = keys.installed || keys.web;
      await fs.writeFile(
        TOKEN_PATH,
        JSON.stringify({
          type: 'authorized_user',
          client_id: key.client_id,
          client_secret: key.client_secret,
          refresh_token: auth.credentials.refresh_token,
        })
      );
    }
  }
  return google.gmail({ version: 'v1', auth });
}

// 1. SEARCH / FILTER / FETCH STARRED OR ALL (Fast Metadata Mode)
 async function searchEmails(gmail, { query = '', labelIds = [], limit = 50 } = {}) {
  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: query,
    labelIds,
    maxResults: Math.min(limit, 500),
    fields: 'messages(id,threadId),nextPageToken',
  });

  const messages = listRes.data.messages || [];
  if (!messages.length) return [];

  const results = [];
  const chunkSize = 25; // Safe concurrency below Gmail's 50-request burst cap

  for (let i = 0; i < messages.length; i += chunkSize) {
    const chunk = messages.slice(i, i + chunkSize);
    const batchData = await Promise.all(
      chunk.map(async (msg) => {
        const res = await gmail.users.messages.get({
          userId: 'me',
          id: msg.id,
          format: 'metadata',
          metadataHeaders: ['From', 'To', 'Subject', 'Date', 'Message-ID'],
          fields: 'id,threadId,labelIds,snippet,payload/headers',
        });
        const headers = Object.fromEntries(
          (res.data.payload?.headers || []).map((h) => [h.name, h.value])
        );
        return {
          id: res.data.id,
          threadId: res.data.threadId,
          labels: res.data.labelIds,
          from: headers.From,
          to: headers.To,
          subject: headers.Subject,
          date: headers.Date,
          messageIdHeader: headers['Message-ID'],
          snippet: res.data.snippet,
        };
      })
    );
    results.push(...batchData);
  }
  return results;
}

// 2. READ FULL EMAIL BODY (Plain Text & HTML)
 async function getFullEmail(gmail, messageId) {
  const res = await gmail.users.messages.get({
    userId: 'me',
    id: messageId,
    format: 'full',
  });

  const extractBody = (part, mimeType) => {
    if (part.mimeType === mimeType && part.body?.data) {
      return Buffer.from(part.body.data, 'base64url').toString('utf-8');
    }
    if (part.parts) {
      for (const subPart of part.parts) {
        const found = extractBody(subPart, mimeType);
        if (found) return found;
      }
    }
    return null;
  };

  return {
    id: res.data.id,
    threadId: res.data.threadId,
    labels: res.data.labelIds,
    textBody: extractBody(res.data.payload, 'text/plain'),
    htmlBody: extractBody(res.data.payload, 'text/html'),
  };
}

// 3. SEND NEW EMAIL OR REPLY IN THREAD
 async function sendEmail(gmail, { to, subject, text, html, threadId, inReplyTo }) {
  const headers = [
    `To: ${to}`,
    `Subject: =?utf-8?B?${Buffer.from(subject).toString('base64')}?=`,
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : '',
    inReplyTo ? `References: ${inReplyTo}` : '',
    'MIME-Version: 1.0',
    html ? 'Content-Type: text/html; charset="UTF-8"' : 'Content-Type: text/plain; charset="UTF-8"',
  ].filter(Boolean);

  const raw = Buffer.from(`${headers.join('\r\n')}\r\n\r\n${html || text}`).toString('base64url');

  const res = await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw, ...(threadId ? { threadId } : {}) },
  });
  return res.data;
}

// 4. STAR, UNSTAR, MARK READ, ARCHIVE, OR APPLY LABELS
 async function modifyLabels(gmail, messageIds, { addLabelIds = [], removeLabelIds = [] }) {
  // Uses batchModify to update up to 1,000 messages in a single call
  await gmail.users.messages.batchModify({
    userId: 'me',
    requestBody: {
      ids: Array.isArray(messageIds) ? messageIds : [messageIds],
      addLabelIds,
      removeLabelIds,
    },
  });
}

// 5. TRASH OR PERMANENTLY DELETE
 async function trashEmail(gmail, messageId) {
  await gmail.users.messages.trash({ userId: 'me', id: messageId });
}

 async function permanentDeleteEmail(gmail, messageId) {
  // Bypasses Trash completely (requires https://mail.google.com/ scope)
  await gmail.users.messages.delete({ userId: 'me', id: messageId });
}

// 6. CREATE A SERVER-SIDE GMAIL FILTER RULE
 async function createServerFilter(gmail, { from, query, addLabelIds = [], removeLabelIds = [] }) {
  const res = await gmail.users.settings.filters.create({
    userId: 'me',
    requestBody: {
      criteria: { ...(from ? { from } : {}), ...(query ? { query } : {}) },
      action: { addLabelIds, removeLabelIds },
    },
  });
  return res.data;
}


//////// new

// ============================================================================
// 7. THREADS (Conversations: Fetch full thread, Trash, Untrash, Modify)
// ============================================================================
 async function getFullThread(gmail, threadId) {
  const res = await gmail.users.threads.get({
    userId: 'me',
    id: threadId,
    format: 'full',
  });
  return res.data;
}

 async function modifyThread(gmail, threadId, { addLabelIds = [], removeLabelIds = [] }) {
  const res = await gmail.users.threads.modify({
    userId: 'me',
    id: threadId,
    requestBody: { addLabelIds, removeLabelIds },
  });
  return res.data;
}

 async function trashThread(gmail, threadId) {
  await gmail.users.threads.trash({ userId: 'me', id: threadId });
}

 async function untrashThread(gmail, threadId) {
  await gmail.users.threads.untrash({ userId: 'me', id: threadId });
}

 async function permanentDeleteThread(gmail, threadId) {
  await gmail.users.threads.delete({ userId: 'me', id: threadId });
}

// ============================================================================
// 8. ATTACHMENTS (Send with Attachments & Download Attachments)
// ============================================================================
 async function sendEmailWithAttachments(
  gmail,
  { to, cc, bcc, subject, text, html, threadId, inReplyTo, attachments = [] }
) {
  // attachments: [{ filename: 'doc.pdf', mimeType: 'application/pdf', content: Buffer }]
  const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const headers = [
    `To: ${to}`,
    cc ? `Cc: ${cc}` : '',
    bcc ? `Bcc: ${bcc}` : '',
    `Subject: =?utf-8?B?${Buffer.from(subject).toString('base64')}?=`,
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : '',
    inReplyTo ? `References: ${inReplyTo}` : '',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].filter(Boolean);

  const bodyParts = [
    `--${boundary}`,
    html
      ? 'Content-Type: text/html; charset="UTF-8"'
      : 'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    html || text || '',
  ];

  for (const att of attachments) {
    const base64Data = Buffer.isBuffer(att.content)
      ? att.content.toString('base64')
      : Buffer.from(att.content).toString('base64');

    bodyParts.push(
      `--${boundary}`,
      `Content-Type: ${att.mimeType}; name="${att.filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${att.filename}"`,
      '',
      base64Data
    );
  }
  bodyParts.push(`--${boundary}--`);

  const raw = Buffer.from(`${headers.join('\r\n')}\r\n\r\n${bodyParts.join('\r\n')}`).toString(
    'base64url'
  );

  const res = await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw, ...(threadId ? { threadId } : {}) },
  });
  return res.data;
}

 async function getAttachment(gmail, messageId, attachmentId) {
  const res = await gmail.users.messages.attachments.get({
    userId: 'me',
    messageId,
    id: attachmentId,
  });
  // Returns a Node.js Buffer ready to be written with fs.writeFile
  return Buffer.from(res.data.data, 'base64url');
}

 async function listAttachmentsFromPayload(payload) {
  const attachments = [];
  const walk = (part) => {
    if (part.filename && part.body?.attachmentId) {
      attachments.push({
        filename: part.filename,
        mimeType: part.mimeType,
        size: part.body.size,
        attachmentId: part.body.attachmentId,
      });
    }
    if (part.parts) part.parts.forEach(walk);
  };
  walk(payload);
  return attachments;
}

// ============================================================================
// 9. DRAFTS (Create, List, Read, Update, Send, Delete)
// ============================================================================
function buildRawMime({ to, cc, bcc, subject, text, html, inReplyTo }) {
  const headers = [
    to ? `To: ${to}` : '',
    cc ? `Cc: ${cc}` : '',
    bcc ? `Bcc: ${bcc}` : '',
    subject ? `Subject: =?utf-8?B?${Buffer.from(subject).toString('base64')}?=` : '',
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : '',
    inReplyTo ? `References: ${inReplyTo}` : '',
    'MIME-Version: 1.0',
    html ? 'Content-Type: text/html; charset="UTF-8"' : 'Content-Type: text/plain; charset="UTF-8"',
  ].filter(Boolean);

  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${html || text || ''}`).toString('base64url');
}

 async function createDraft(gmail, { to, cc, bcc, subject, text, html, threadId, inReplyTo }) {
  const raw = buildRawMime({ to, cc, bcc, subject, text, html, inReplyTo });
  const res = await gmail.users.drafts.create({
    userId: 'me',
    requestBody: {
      message: { raw, ...(threadId ? { threadId } : {}) },
    },
  });
  return res.data;
}

 async function listDrafts(gmail, limit = 50) {
  const res = await gmail.users.drafts.list({
    userId: 'me',
    maxResults: Math.min(limit, 500),
  });
  return res.data.drafts || [];
}

 async function getDraft(gmail, draftId) {
  const res = await gmail.users.drafts.get({
    userId: 'me',
    id: draftId,
    format: 'full',
  });
  return res.data;
}

 async function updateDraft(
  gmail,
  draftId,
  { to, cc, bcc, subject, text, html, threadId, inReplyTo }
) {
  const raw = buildRawMime({ to, cc, bcc, subject, text, html, inReplyTo });
  const res = await gmail.users.drafts.update({
    userId: 'me',
    id: draftId,
    requestBody: {
      message: { raw, ...(threadId ? { threadId } : {}) },
    },
  });
  return res.data;
}

 async function sendDraft(gmail, draftId) {
  const res = await gmail.users.drafts.send({
    userId: 'me',
    requestBody: { id: draftId },
  });
  return res.data;
}

 async function deleteDraft(gmail, draftId) {
  await gmail.users.drafts.delete({ userId: 'me', id: draftId });
}

// ============================================================================
// 10. LABELS CRUD (List, Create Custom Label, Update Color/Name, Delete)
// ============================================================================
 async function listLabels(gmail) {
  const res = await gmail.users.labels.list({ userId: 'me' });
  return res.data.labels || [];
}

 async function createLabel(
  gmail,
  {
    name,
    labelListVisibility = 'labelShow',
    messageListVisibility = 'show',
    backgroundColor,
    textColor,
  }
) {
  const res = await gmail.users.labels.create({
    userId: 'me',
    requestBody: {
      name,
      labelListVisibility,
      messageListVisibility,
      ...(backgroundColor && textColor ? { color: { backgroundColor, textColor } } : {}),
    },
  });
  return res.data;
}

 async function updateLabel(gmail, labelId, updates) {
  const res = await gmail.users.labels.patch({
    userId: 'me',
    id: labelId,
    requestBody: updates,
  });
  return res.data;
}

 async function deleteLabel(gmail, labelId) {
  await gmail.users.labels.delete({ userId: 'me', id: labelId });
}

// ============================================================================
// 11. UNTRASH & BATCH DELETE MESSAGES
// ============================================================================
 async function untrashEmail(gmail, messageId) {
  await gmail.users.messages.untrash({ userId: 'me', id: messageId });
}

 async function batchPermanentDeleteEmails(gmail, messageIds) {
  await gmail.users.messages.batchDelete({
    userId: 'me',
    requestBody: { ids: messageIds },
  });
}

// ============================================================================
// 12. SERVER-SIDE FILTERS (List, Get, Delete)
// ============================================================================
 async function listServerFilters(gmail) {
  const res = await gmail.users.settings.filters.list({ userId: 'me' });
  return res.data.filter || [];
}

 async function deleteServerFilter(gmail, filterId) {
  await gmail.users.settings.filters.delete({ userId: 'me', id: filterId });
}

// ============================================================================
// 13. SETTINGS: VACATION RESPONDER, SIGNATURES / SEND-AS & FORWARDING
// ============================================================================
 async function getVacationSettings(gmail) {
  const res = await gmail.users.settings.getVacation({ userId: 'me' });
  return res.data;
}

 async function setVacationResponder(
  gmail,
  {
    enableAutoReply = true,
    responseSubject = '',
    responseBodyHtml = '',
    restrictToContacts = false,
    restrictToDomain = false,
    startTimeMs,
    endTimeMs,
  }
) {
  const res = await gmail.users.settings.updateVacation({
    userId: 'me',
    requestBody: {
      enableAutoReply,
      responseSubject,
      responseBodyHtml,
      restrictToContacts,
      restrictToDomain,
      ...(startTimeMs ? { startTime: String(startTimeMs) } : {}),
      ...(endTimeMs ? { endTime: String(endTimeMs) } : {}),
    },
  });
  return res.data;
}

 async function listSendAsAliases(gmail) {
  const res = await gmail.users.settings.sendAs.list({ userId: 'me' });
  return res.data.sendAs || [];
}

 async function updateSignature(gmail, sendAsEmail, signatureHtml) {
  const res = await gmail.users.settings.sendAs.patch({
    userId: 'me',
    sendAsEmail,
    requestBody: { signature: signatureHtml },
  });
  return res.data;
}

 async function getAutoForwarding(gmail) {
  const res = await gmail.users.settings.getAutoForwarding({ userId: 'me' });
  return res.data;
}

 async function setAutoForwarding(
  gmail,
  { enabled, emailAddress, disposition = 'leaveInInbox' }
) {
  // disposition options: 'leaveInInbox', 'archive', 'trash', 'markRead'
  const res = await gmail.users.settings.updateAutoForwarding({
    userId: 'me',
    requestBody: { enabled, emailAddress, disposition },
  });
  return res.data;
}

// ============================================================================
// 14. PROFILE, HISTORY SYNC & REAL-TIME PUSH NOTIFICATIONS (PUB/SUB)
// ============================================================================
 async function getUserProfile(gmail) {
  // Returns emailAddress, messagesTotal, threadsTotal, and current historyId
  const res = await gmail.users.getProfile({ userId: 'me' });
  return res.data;
}

 async function getHistoryChanges(gmail, startHistoryId, labelId) {
  // Efficiently syncs only changes (added/deleted messages, label edits) since startHistoryId
  const res = await gmail.users.history.list({
    userId: 'me',
    startHistoryId: String(startHistoryId),
    ...(labelId ? { labelId } : {}),
  });
  return res.data;
}

 async function watchInbox(gmail, { topicName, labelIds = ['INBOX'] }) {
  // Registers a Google Cloud Pub/Sub topic to receive real-time webhook push notifications
  const res = await gmail.users.watch({
    userId: 'me',
    requestBody: {
      topicName, // e.g., 'projects/my-project/topics/gmail-updates'
      labelIds,
    },
  });
  return res.data;
}

 async function stopWatchInbox(gmail) {
  await gmail.users.stop({ userId: 'me' });
}


export {
  getGmailClient,
  searchEmails,
  getFullEmail,
  sendEmail, // verify again (sends live external email)
  modifyLabels,
  trashEmail,
  permanentDeleteEmail, // verify again (irreversible permanent delete, bypasses Trash)
  createServerFilter,
  getFullThread,
  modifyThread,
  trashThread,
  untrashThread,
  permanentDeleteThread, // verify again (irreversible permanent delete of entire thread)
  sendEmailWithAttachments, // verify again (sends live external email with files)
  getAttachment,
  listAttachmentsFromPayload,
  createDraft,
  listDrafts,
  getDraft,
  updateDraft,
  sendDraft, // verify again (sends live external email)
  deleteDraft, // verify again (irreversible draft deletion)
  listLabels,
  createLabel,
  updateLabel,
  deleteLabel, // verify again (permanently removes label definition)
  untrashEmail,
  batchPermanentDeleteEmails, // verify again (bulk irreversible permanent delete, bypasses Trash)
  listServerFilters,
  deleteServerFilter, // verify again (permanently deletes inbox rule)
  getVacationSettings,
  setVacationResponder, // verify again (triggers automatic external replies)
  listSendAsAliases,
  updateSignature,
  getAutoForwarding,
  setAutoForwarding, // verify again (routes incoming mail to an external address)
  getUserProfile,
  getHistoryChanges,
  watchInbox,
  stopWatchInbox, // verify again (halts real-time webhook notifications)
};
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

export async function getGmailClient() {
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
export async function searchEmails(gmail, { query = '', labelIds = [], limit = 50 } = {}) {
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
export async function getFullEmail(gmail, messageId) {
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
export async function sendEmail(gmail, { to, subject, text, html, threadId, inReplyTo }) {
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
export async function modifyLabels(gmail, messageIds, { addLabelIds = [], removeLabelIds = [] }) {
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
export async function trashEmail(gmail, messageId) {
  await gmail.users.messages.trash({ userId: 'me', id: messageId });
}

export async function permanentDeleteEmail(gmail, messageId) {
  // Bypasses Trash completely (requires https://mail.google.com/ scope)
  await gmail.users.messages.delete({ userId: 'me', id: messageId });
}

// 6. CREATE A SERVER-SIDE GMAIL FILTER RULE
export async function createServerFilter(gmail, { from, query, addLabelIds = [], removeLabelIds = [] }) {
  const res = await gmail.users.settings.filters.create({
    userId: 'me',
    requestBody: {
      criteria: { ...(from ? { from } : {}), ...(query ? { query } : {}) },
      action: { addLabelIds, removeLabelIds },
    },
  });
  return res.data;
}
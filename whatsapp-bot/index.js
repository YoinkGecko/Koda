import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');

  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(`Using WA Web v${version.join('.')}, isLatest: ${isLatest}`);

  const sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.macOS('Chrome'),
    logger: pino({ level: 'silent' }),
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('Scan this QR code with WhatsApp -> Linked Devices:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log('Connection closed. Status:', statusCode, 'Reconnecting:', shouldReconnect);
      if (shouldReconnect) {
        startWhatsApp();
      }
    } else if (connection === 'open') {
      console.log('Connected to WhatsApp!');

      // 👇 Replace with target phone number (Country code + number, no '+' or spaces)
      const phoneNumber = '919920621584'; 
      const jid = `${phoneNumber}@s.whatsapp.net`;

      await sock.sendMessage(jid, {
        text: 'hello from kartkeya sharma',
      });

      console.log(`Message sent to ${phoneNumber}!`);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const senderJid = msg.key.remoteJid;
      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        '';

      console.log(`Message from ${senderJid}: ${text}`);

      if (text.toLowerCase() === 'ping') {
        await sock.sendMessage(senderJid, { text: 'pong' });
      }
    }
  });
}

startWhatsApp();
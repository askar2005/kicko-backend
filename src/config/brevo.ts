import 'dotenv/config';
import { BrevoClient } from '@getbrevo/brevo';

const apiKey = process.env.BREVO_API_KEY?.trim();
const senderEmail = process.env.SENDER_EMAIL?.trim();
const isProduction = process.env.NODE_ENV === 'production';

export const isEmailConfigured = Boolean(apiKey && senderEmail);

if (!isEmailConfigured) {
  const missing: string[] = [];
  if (!apiKey) missing.push('BREVO_API_KEY');
  if (!senderEmail) missing.push('SENDER_EMAIL');

  const msg =
    `Missing email configuration: ${missing.join(', ')}. ` +
    'SENDER_EMAIL must be verified in your Brevo account (Senders & IP → Senders).';

  if (isProduction) {
    throw new Error(msg);
  } else {
    console.warn(`[Brevo] ${msg} Falling back to devOtp in development mode.`);
  }
}

const brevoClient = isEmailConfigured
  ? new BrevoClient({ apiKey: apiKey! })
  : null;

export default brevoClient;

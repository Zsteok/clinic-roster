import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { RequestError } from './operations.ts';

export type Delivery = (channel: 'email' | 'sms', destination: string, code: string) => Promise<void>;

export function accountDelivery(dataDir: string, env = process.env) {
  const emailConfigured = Boolean(env.RESEND_API_KEY && env.AUTH_EMAIL_FROM);
  const smsConfigured = Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.AUTH_SMS_FROM);
  const local = env.AUTH_REQUIRE_DELIVERY !== '1';
  const deliver: Delivery = async (channel, destination, code) => {
    const text = `Clinic Roster verification code: ${code}. It expires after 10 minutes.`;
    let response: Response;
    try {
      if (channel === 'email' && emailConfigured) {
        response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: env.AUTH_EMAIL_FROM, to: [destination], subject: 'Clinic Roster verification code', text }),
          signal: AbortSignal.timeout(10_000),
        });
      } else if (channel === 'sms' && smsConfigured) {
        const credentials = Buffer.from(env.TWILIO_ACCOUNT_SID + ':' + env.TWILIO_AUTH_TOKEN).toString('base64');
        const path = 'https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(env.TWILIO_ACCOUNT_SID!) + '/Messages.json';
        response = await fetch(path, {
          method: 'POST',
          headers: { Authorization: 'Basic ' + credentials, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ From: env.AUTH_SMS_FROM!, To: destination, Body: text }),
          signal: AbortSignal.timeout(10_000),
        });
      } else {
        if (!local) throw new Error('Message delivery unconfigured');
        writeFileSync(join(dataDir, 'last-' + channel + '-code.txt'),
          [text, 'Destination: ' + destination, 'Issued: ' + new Date().toISOString(), ''].join('\n'),
          { encoding: 'utf8', mode: 0o600 });
        return;
      }
      if (!response.ok) throw new Error('Delivery request rejected');
    } catch {
      throw new RequestError(503, 'Verification delivery is unavailable.');
    }
  };
  return { deliver, deliveryModes: { email: emailConfigured ? 'provider' : local ? 'local' : 'unavailable',
    sms: smsConfigured ? 'provider' : local ? 'local' : 'unavailable' } };
}

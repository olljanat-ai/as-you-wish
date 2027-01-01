// Messages by email. What they say and who gets them is decided in rules.js and server.js, here they only go out.
import nodemailer from 'nodemailer';

const { SMTP_URL: smtp, MAIL_FROM: from, APP_URL: link } = process.env;
export const mail = smtp ? { error: null, sent: null } : null;
if (smtp && !(from && link)) throw new Error('SMTP_URL also needs MAIL_FROM and APP_URL');
const near = smtp && ['localhost', '127.0.0.1'].includes(new URL(smtp).hostname);
const post = smtp && nodemailer.createTransport(smtp, { requireTLS: !near, ignoreTLS: near, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000, disableFileAccess: true, disableUrlAccess: true });

// A link and the sentences an owner has approved. What a record holds stays in the app.
export async function send(to, app, lines) {
  try {
    await post.sendMail({ from, to: { address: to, name: '' }, subject: lines.length > 1 ? `${app}: ${lines.length} messages` : `${app}: ${lines[0]}`, text: `${lines.join('\n')}\n\nOpen the app: ${link}\n\nYou can turn these messages off there, under your name.\n` });
    Object.assign(mail, { error: null, sent: new Date().toISOString() });
    return true;
  } catch (e) {
    mail.error = String(e.message).slice(0, 300);
    console.error(`Email: ${mail.error.replaceAll(to, '…')}`);
    return e.responseCode >= 500 && e.command === 'RCPT TO'; // this address will never work, so it is not tried again
  }
}

// Says when something breaks, without needing another service: every error is written to the log with its context,
// and the admin is emailed about it. The same error is emailed at most once every 30 minutes, and no more than 10
// error emails go out in an hour, so a failing server cannot flood the inbox.
const { sendMail } = require('./mailer');

const REPEAT_AFTER = 30 * 60 * 1000;
const PER_HOUR = 10;
const lastSent = new Map();
let recent = [];

function shouldEmail(key, now) {
  recent = recent.filter((t) => now - t < 60 * 60 * 1000);
  if (recent.length >= PER_HOUR || now - (lastSent.get(key) ?? 0) < REPEAT_AFTER) return false;
  if (lastSent.size > 500) lastSent.clear();
  lastSent.set(key, now);
  recent.push(now);
  return true;
}

// `where` names what was happening, e.g. "POST /api/orders/checkout". Never pass request bodies: they hold
// passwords and bank details.
function reportError(err, where) {
  const message = err?.message ?? String(err);
  console.error(JSON.stringify({ level: 'error', time: new Date().toISOString(), where, message, stack: err?.stack }));
  if (!process.env.ADMIN_ALERT_EMAIL || !shouldEmail(`${where.replace(/[a-f\d]{24}/gi, ':id')}|${message}`, Date.now())) return Promise.resolve();
  const text = `Something went wrong on Square Market.\n\nWhere: ${where}\nWhen: ${new Date().toISOString()}\n\n${String(err?.stack ?? message).slice(0, 4000)}`;
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return sendMail({ to: process.env.ADMIN_ALERT_EMAIL, subject: `Square Market error: ${where}`.slice(0, 150), text, html: `<pre>${escaped}</pre>` });
}

module.exports = { reportError };

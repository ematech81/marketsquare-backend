const Notification = require('../models/Notification');
const User = require('../models/User');
const { afterCommit } = require('../utils/atomic');

// In-app notifications. They never throw: a problem here must not break an order, a payment or a approval.
// Pass `user` as an id (or a user document).
// Inside a transaction they wait until it is saved, so nobody is told about something that was rolled back.
const notifyUser = (user, content) => new Promise((resolve) => afterCommit(() => saveNotification(user, content).then(resolve)));
const notifyAdmins = (content) => new Promise((resolve) => afterCommit(() => tellAdmins(content).then(resolve)));

async function saveNotification(user, { type, title, body, link }) {
  try {
    if (!user) return null;
    return await Notification.create({ user: user._id ?? user, type, title, body, link });
  } catch (err) {
    console.error('Notification failed:', err.message);
    return null;
  }
}

// Every admin account hears about it (the shop owner, and anyone they add).
async function tellAdmins(content) {
  try {
    const admins = await User.find({ role: 'admin' }).select('_id');
    await Promise.all(admins.map((a) => saveNotification(a._id, content)));
  } catch (err) {
    console.error('Admin notification failed:', err.message);
  }
}

module.exports = { notifyUser, notifyAdmins };

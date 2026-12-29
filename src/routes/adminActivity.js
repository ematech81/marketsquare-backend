const router = require('express').Router();
const AuditLog = require('../models/AuditLog');
const { protect, requireRole } = require('../middleware/auth');
const { PAGE_SIZE, pageOf, pagesFor } = require('../utils/paging');

router.use(protect, requireRole('admin'));

router.get('/activity', async (req, res) => {
  const page = pageOf(req);
  const [entries, total] = await Promise.all([
    AuditLog.find().sort({ createdAt: -1, _id: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
    AuditLog.countDocuments(),
  ]);
  res.json({
    entries: entries.map((e) => ({ id: e._id, at: e.createdAt, who: e.actorEmail, action: e.action, path: e.path, details: e.details, ip: e.ip })),
    page,
    pages: pagesFor(total),
  });
});

module.exports = router;

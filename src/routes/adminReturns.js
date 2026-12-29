const router = require('express').Router();
const { z } = require('zod');
const ReturnRequest = require('../models/ReturnRequest');
const validate = require('../middleware/validate');
const { protect, requireRole } = require('../middleware/auth');
const HttpError = require('../utils/httpError');
const { REASONS, decideReturn, receiveReturn } = require('../services/returns');
const { PAGE_SIZE, pageOf, pagesFor } = require('../utils/paging');

router.use(protect, requireRole('admin'));

const view = (r) => ({
  id: r._id,
  orderNumber: r.order?.orderNumber,
  customer: r.user?.name ?? '-',
  phone: r.user?.phone,
  seller: r.vendor?.businessName ?? 'Square Market',
  items: r.items.map((i) => ({ title: i.title, quantity: i.quantity, price: i.price })),
  reason: REASONS[r.reason],
  details: r.details,
  status: r.status,
  decisionNote: r.decisionNote,
  refundAmount: r.refundAmount,
  createdAt: r.createdAt,
});

router.get('/returns', async (req, res) => {
  const filter = req.query.status === 'all' ? {} : { status: { $in: ['requested', 'approved'] } };
  const page = pageOf(req);
  const [returns, total] = await Promise.all([
    ReturnRequest.find(filter)
      .populate('order', 'orderNumber')
      .populate('user', 'name phone')
      .populate('vendor', 'businessName')
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE),
    ReturnRequest.countDocuments(filter),
  ]);
  res.json({ returns: returns.map(view), page, pages: pagesFor(total), total });
});

const id = (req) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) throw new HttpError(404, 'Return not found');
  return req.params.id;
};

router.post('/returns/:id/decision', validate(z.object({ decision: z.enum(['approve', 'reject']), note: z.string().trim().max(300).optional() })), async (req, res) => {
  const { decision, note } = req.body;
  if (decision === 'reject' && !note) throw new HttpError(400, 'note: Tell the customer why');
  const request = await decideReturn(id(req), decision, note);
  res.json({ status: request.status });
});

router.post('/returns/:id/receive', validate(z.object({ restock: z.boolean(), note: z.string().trim().max(300).optional() })), async (req, res) => {
  const request = await receiveReturn(id(req), req.body);
  res.json({ status: request.status, refundAmount: request.refundAmount });
});

module.exports = router;

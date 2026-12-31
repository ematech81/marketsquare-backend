const router = require('express').Router();
const { z } = require('zod');
const Banner = require('../models/Banner');
const Product = require('../models/Product');
const validate = require('../middleware/validate');
const { protect, requireRole } = require('../middleware/auth');
const HttpError = require('../utils/httpError');
const { signUpload } = require('../utils/cloudinary');
const { publishBanner } = require('../services/promotions');
const { blockedVendorIds } = require('../services/sellers');

// The store's own banners. Vendors' paid banners are counted separately, by the "banner slots" setting.
const MAX_BANNERS = 10;
const own = { promotion: null };
const notExpired = () => ({ $or: [{ endsAt: null }, { endsAt: { $gt: new Date() } }] });

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// What a ready-made design is drawn from, always as the product is now. A product that cannot be bought at the
// moment has no banner until it can.
async function cardsFor(banners) {
  const ids = banners.filter((b) => b.theme && !b.image?.url).map((b) => b.product);
  if (ids.length === 0) return new Map();
  const products = await Product.find({ _id: { $in: ids }, status: 'active', stock: { $gt: 0 }, vendor: { $nin: await blockedVendorIds() } }).populate('vendor', 'businessName');
  return new Map(products.filter((p) => p.images[0]).map((p) => [String(p._id), p]));
}

// ---------- Public: what the home page shows ----------

router.get('/banners', async (req, res) => {
  const all = await Banner.find({ active: true, ...notExpired() }).sort({ order: 1, createdAt: 1 });
  // The store's own banners keep the admin's order. Paid ones follow in a new order each time, so none is always last.
  const banners = [...all.filter((b) => !b.promotion), ...shuffle(all.filter((b) => b.promotion))];
  const products = await cardsFor(banners);
  const slides = banners.map((b) => {
    if (b.image?.url) {
      return { id: b._id, image: b.image.url, width: b.image.width, height: b.image.height, mobileImage: b.mobileImage?.url, alt: b.alt, link: b.link || undefined };
    }
    const p = products.get(String(b.product));
    if (!p) return null;
    const card = { theme: b.theme, title: p.title, price: p.price, oldPrice: p.compareAtPrice, image: p.images[0].url, seller: p.vendor?.businessName ?? 'Square Market' };
    return { id: b._id, alt: p.title, link: `/products/${p.slug}`, card };
  });
  res.json({ banners: slides.filter(Boolean) });
});

// ---------- Admin: add, change, order and remove banners ----------

const admin = require('express').Router();
admin.use(protect, requireRole('admin'));

const image = z.object({
  url: z.string().url().refine((u) => u.startsWith('https://'), 'The image address must start with https://'),
  publicId: z.string().optional(),
  width: z.number().int().positive().max(20000).optional(),
  height: z.number().int().positive().max(20000).optional(),
});

// A link may only go to a page on this site, or to a full https:// address. This blocks "javascript:" and similar tricks.
const link = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === '' || /^\/(?!\/)/.test(v) || /^https:\/\/[^\s]+$/i.test(v), 'The link must start with / (a page on this site) or https://')
  .optional()
  .transform((v) => v || undefined);

const bannerSchema = z.object({
  title: z.string().trim().min(2, 'Give the banner a name').max(80),
  image,
  mobileImage: image.optional(),
  alt: z.string().trim().min(3, 'Describe what the banner shows, in a few words').max(125, 'Keep the description under 125 characters'),
  link,
  active: z.boolean().default(true),
});

admin.get('/banners', async (req, res) => {
  const banners = await Banner.find(notExpired()).sort({ order: 1, createdAt: 1 }).populate('product', 'title price images');
  res.json({ banners, max: MAX_BANNERS, themes: Banner.THEMES });
});

admin.get('/banners/:id', async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) throw new HttpError(404, 'Banner not found');
  res.json({ banner });
});

admin.post('/banners', validate(bannerSchema), async (req, res) => {
  if ((await Banner.countDocuments(own)) >= MAX_BANNERS) {
    throw new HttpError(409, `You can have ${MAX_BANNERS} banners of your own. Remove one before adding another`);
  }
  const last = await Banner.findOne().sort({ order: -1 });
  const banner = await Banner.create({ ...req.body, order: (last?.order ?? -1) + 1 });
  res.status(201).json({ banner });
});

admin.put('/banners/:id', validate(bannerSchema), async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) throw new HttpError(404, 'Banner not found');
  // A paid banner's design can be corrected, but it stays linked to the product that was paid for, and showing.
  const locked = banner.promotion ? { link: banner.link, active: true } : {};
  // Uploading a design replaces a ready-made one.
  banner.set({ ...req.body, mobileImage: req.body.mobileImage, theme: undefined, ...locked });
  await banner.save();
  res.json({ banner });
});

// Sets the order: the ids, first to last.
admin.patch('/banners-order', validate(z.object({ ids: z.array(z.string().regex(/^[a-f\d]{24}$/i)).max(100) })), async (req, res) => {
  await Banner.bulkWrite(req.body.ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { order: i } } } })));
  res.json({ banners: await Banner.find(notExpired()).sort({ order: 1, createdAt: 1 }) });
});

admin.patch('/banners/:id/active', validate(z.object({ active: z.boolean() })), async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) throw new HttpError(404, 'Banner not found');
  if (banner.promotion) throw new HttpError(409, 'A vendor paid for this banner. To take it down, end it on the Promotions page');
  banner.active = req.body.active;
  await banner.save();
  res.json({ banner });
});

// Another colour for a ready-made design.
admin.patch('/banners/:id/theme', validate(z.object({ theme: z.enum(Banner.THEMES) })), async (req, res) => {
  const banner = await Banner.findOneAndUpdate({ _id: req.params.id, theme: { $ne: null } }, { theme: req.body.theme }, { new: true });
  if (!banner) throw new HttpError(404, 'That banner has no ready-made design');
  res.json({ banner });
});

admin.delete('/banners/:id', async (req, res) => {
  const banner = await Banner.findById(req.params.id);
  if (!banner) throw new HttpError(404, 'Banner not found');
  if (banner.promotion && banner.endsAt > new Date()) {
    throw new HttpError(409, 'A vendor paid for this banner. To take it down, end it on the Promotions page');
  }
  await banner.deleteOne();
  res.json({ ok: true });
});

admin.post('/banners-upload-sign', (req, res) => {
  res.json(signUpload('squaremarket/banners', req.body?.name));
});

// Publishing a waiting banner starts its paid days: either an uploaded design, or { ready: true } for a ready-made one.
const design = bannerSchema.pick({ title: true, image: true, mobileImage: true, alt: true });
const checkDesign = validate(design);
admin.post(
  '/promotions/:id/publish',
  (req, res, next) => (req.body?.ready === true ? next() : checkDesign(req, res, next)),
  async (req, res) => {
    const banner = await publishBanner(req.params.id, req.body.ready === true ? null : req.body);
    res.status(201).json({ banner });
  }
);

module.exports = { publicRouter: router, adminRouter: admin };

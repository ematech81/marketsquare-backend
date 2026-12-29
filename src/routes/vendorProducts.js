const router = require('express').Router();
const Category = require('../models/Category');
const Product = require('../models/Product');
const validate = require('../middleware/validate');
const { protect } = require('../middleware/auth');
const { requireVendor } = require('../middleware/vendor');
const HttpError = require('../utils/httpError');
const { freeSlug, changeSlug } = require('../utils/slug');
const { productSchema } = require('../utils/productSchema');
const { signUpload } = require('../utils/cloudinary');
const { notifyAdmins } = require('../services/notifications');
const { needsReview, reviewStatus } = require('../services/listingReview');

router.use(protect, requireVendor);

async function ownProduct(req) {
  const product = await Product.findOne({ _id: req.params.id, vendor: req.vendor._id });
  if (!product) throw new HttpError(404, 'Product not found');
  return product;
}

async function assertCategory(id) {
  if (!(await Category.exists({ _id: id }))) throw new HttpError(400, 'category: Choose a category');
}

router.get('/products', async (req, res) => {
  const products = await Product.find({ vendor: req.vendor._id }).sort({ createdAt: -1 }).populate('category', 'name slug');
  res.json({ products });
});

router.get('/products/:id', async (req, res) => {
  res.json({ product: await ownProduct(req) });
});

// Tells the product form whether a new listing will be checked first, so the vendor knows what to expect.
router.get('/listing-review', async (req, res) => {
  res.json(await reviewStatus(req.vendor));
});

// A vendor can save a draft, or publish. Publishing goes to the admin for review first when the rules say so
// (new vendors, 18+ products, or a vendor the admin wants to check).
router.post('/products', validate(productSchema), async (req, res) => {
  await assertCategory(req.body.category);
  const review = await needsReview(req.vendor, req.body);
  const status = req.body.status === 'active' ? (review ? 'pending' : 'active') : 'draft';
  const slug = await freeSlug(Product, req.body.slug || req.body.title);
  const product = await Product.create({ ...req.body, status, slug, vendor: req.vendor._id });
  if (status === 'pending') {
    notifyAdmins({ type: 'admin_product_review', title: 'Product waiting for review', body: `${req.vendor.businessName}: ${product.title}`, link: '/products' });
  }
  res.status(201).json({ product });
});

// Everything a customer can read or see on a listing. Price and stock are left out on purpose.
const shownToCustomers = (p) =>
  JSON.stringify([
    p.title,
    p.description,
    String(p.category),
    Boolean(p.ageRestricted),
    p.brand || '',
    p.sku || '',
    p.gtin || '',
    p.seoTitle || '',
    p.seoDescription || '',
    [...(p.tags ?? [])],
    [...(p.highlights ?? [])],
    (p.details ?? []).map((d) => [d.label, d.value]),
    (p.variants ?? []).map((v) => [v.name, [...v.options]]),
    p.images.map((i) => [i.url, i.alt || '']),
  ]);

router.put('/products/:id', validate(productSchema), async (req, res) => {
  await assertCategory(req.body.category);
  const product = await ownProduct(req);
  // A product that is 18+ now, or was before this edit, is always checked: removing the mark must not slip through.
  const review = product.ageRestricted || (await needsReview(req.vendor, req.body));

  // Changing what a customer reads or sees on a live product sends it back for review. Price and stock never do.
  // Turning the 18+ mark on or off counts, so a vendor cannot quietly remove it.
  const contentChanged =
    shownToCustomers(product) !== shownToCustomers(req.body) || Boolean(req.body.slug && req.body.slug !== product.slug);

  let status;
  if (req.body.status === 'draft') status = 'draft';
  else if (product.status === 'active' && !(contentChanged && review)) status = 'active';
  else status = review ? 'pending' : 'active';

  const { slug: wantedSlug, ...fields } = req.body;
  product.set({ ...fields, status, rejectionReason: undefined });
  await changeSlug(Product, product, wantedSlug);
  await product.save();
  if (status === 'pending') {
    notifyAdmins({ type: 'admin_product_review', title: 'Product waiting for review', body: `${req.vendor.businessName}: ${product.title}`, link: '/products' });
  }
  res.json({ product });
});

router.delete('/products/:id', async (req, res) => {
  const product = await ownProduct(req);
  await product.deleteOne();
  res.json({ ok: true });
});

router.post('/uploads/sign', (req, res) => {
  res.json(signUpload(`squaremarket/vendors/${req.vendor._id}`, req.body?.name));
});

module.exports = router;

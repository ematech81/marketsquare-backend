const Vendor = require('../models/Vendor');

// A vendor who is suspended (or no longer approved) sells nothing: their listings are hidden and cannot be bought.
// The listings are kept, so they come back if the vendor is approved again.
const blockedVendorIds = () => Vendor.find({ status: { $ne: 'approved' } }).distinct('_id');

// The store's own products have no vendor and are always on sale.
const isSelling = async (vendorId) => !vendorId || Boolean(await Vendor.exists({ _id: vendorId, status: 'approved' }));

module.exports = { blockedVendorIds, isSelling };

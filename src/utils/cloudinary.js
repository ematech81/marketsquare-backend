const crypto = require('crypto');
const HttpError = require('./httpError');
const { slugify } = require('./slug');

// The browser uploads straight to Cloudinary with this signature, so image bytes never pass through the API.
// `name` (the product title) becomes the start of the photo's file name, e.g. "ankara-shirt-3fa91c", because
// search engines read file names. The name is part of what is signed, so it cannot be changed in the browser.
function signUpload(folder, name) {
  const { CLOUDINARY_CLOUD_NAME: cloudName, CLOUDINARY_API_KEY: apiKey, CLOUDINARY_API_SECRET: secret } = process.env;
  if (!cloudName || !apiKey || !secret) {
    throw new HttpError(503, 'Image uploads are not set up yet. Add the Cloudinary keys to api/.env');
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const base = slugify(name ?? '').slice(0, 60);
  const publicId = base ? `${base}-${crypto.randomBytes(3).toString('hex')}` : undefined;

  // Cloudinary signs the parameters in alphabetical order.
  const toSign = [`folder=${folder}`, ...(publicId ? [`public_id=${publicId}`] : []), `timestamp=${timestamp}`].join('&');
  const signature = crypto.createHash('sha1').update(`${toSign}${secret}`).digest('hex');
  return { cloudName, apiKey, timestamp, folder, signature, ...(publicId ? { publicId } : {}) };
}

// Identity documents are uploaded as "authenticated": unlike product photos, they have no address anyone can open.
const uploadsReady = () => Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);

const sign = (params, secret) =>
  crypto
    .createHash('sha1')
    .update(`${Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&')}${secret}`)
    .digest('hex');

function signPrivateUpload(folder) {
  if (!uploadsReady()) throw new HttpError(503, 'Image uploads are not set up yet. Add the Cloudinary keys to api/.env');
  const { CLOUDINARY_CLOUD_NAME: cloudName, CLOUDINARY_API_KEY: apiKey, CLOUDINARY_API_SECRET: secret } = process.env;
  const params = { allowed_formats: 'jpg,png,webp', folder, timestamp: Math.floor(Date.now() / 1000), type: 'authenticated' };
  return { cloudName, apiKey, ...params, signature: sign(params, secret) };
}

// A link to a private file that stops working after a few minutes.
function privateUrl({ publicId, format }, minutes = 5) {
  if (!uploadsReady()) throw new HttpError(503, 'Image uploads are not set up yet. Add the Cloudinary keys to api/.env');
  const { CLOUDINARY_CLOUD_NAME: cloudName, CLOUDINARY_API_KEY: apiKey, CLOUDINARY_API_SECRET: secret } = process.env;
  const now = Math.floor(Date.now() / 1000);
  const params = { expires_at: now + minutes * 60, format, public_id: publicId, timestamp: now, type: 'authenticated' };
  const query = new URLSearchParams({ ...params, api_key: apiKey, signature: sign(params, secret) });
  return `https://api.cloudinary.com/v1_1/${cloudName}/image/download?${query}`;
}

module.exports = { signUpload, signPrivateUpload, privateUrl, uploadsReady };

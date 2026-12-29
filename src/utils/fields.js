const { z } = require('zod');

// A person's or business's name appears in emails Square Market sends, so it must not be able to carry a web address.
const LINK = /(https?:|www\.|\/\/|[a-z0-9-]\.(com|net|org|ng|io|co|info|xyz|ly|me|app|link|shop)\b)/i;

const name = (missing, max = 80) =>
  z
    .string()
    .trim()
    .min(2, missing)
    .max(max, `Keep it under ${max} characters`)
    .refine((v) => !LINK.test(v) && !/[<>\r\n]/.test(v), 'A name cannot contain a web address or the characters < >');

const text = (min, max, missing) => z.string().trim().min(min, missing).max(max, `Keep it under ${max} characters`);

const email = z.string().trim().toLowerCase().max(254, 'That email address is too long').email('Enter a valid email');

module.exports = { name, text, email };

const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ['customer', 'vendor', 'admin'], default: 'customer' },
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
    // Goes up when the password changes. A sign-in made before that no longer works.
    sessionVersion: { type: Number, default: 0 },
    // Password reset: only a hash of the emailed token is stored.
    resetTokenHash: { type: String, select: false },
    resetExpires: { type: Date, select: false },
    // Set when the person opens the link sent to their email address.
    emailVerifiedAt: Date,
    verifyTokenHash: { type: String, select: false },
    verifyExpires: { type: Date, select: false },
    // Second sign-in step with an authenticator app. The key is stored encrypted, backup codes only as hashes.
    totpEnabled: { type: Boolean, default: false },
    totpSecret: { type: String, select: false },
    totpLastStep: { type: Number, select: false },
    totpFails: { type: Number, default: 0, select: false },
    totpLockedUntil: { type: Date, select: false },
    backupCodes: { type: [String], default: undefined, select: false },
  },
  { timestamps: true }
);

userSchema.methods.toPublic = function toPublic() {
  return {
    id: this._id,
    name: this.name,
    email: this.email,
    phone: this.phone,
    role: this.role,
    status: this.status,
    emailVerified: Boolean(this.emailVerifiedAt),
    twoFactor: Boolean(this.totpEnabled),
  };
};

module.exports = mongoose.model('User', userSchema);

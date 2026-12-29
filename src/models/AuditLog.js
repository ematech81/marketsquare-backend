const mongoose = require('mongoose');

// What was done with admin powers, by whom and from where. Entries are only ever added.
const auditSchema = new mongoose.Schema(
  {
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    actorEmail: String,
    action: { type: String, required: true },
    path: String,
    details: String,
    ip: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
auditSchema.index({ createdAt: -1 });

module.exports = mongoose.model('AuditLog', auditSchema);

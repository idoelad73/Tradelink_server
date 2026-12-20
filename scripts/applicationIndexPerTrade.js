/**
 * One-time index change: a trade pro can apply to a project once PER TRADE.
 *
 * The messages collection had a unique index "one application per trade pro
 * per project" ({ tradePro, site, type }). A pro who offers two trades could
 * therefore apply for only one of the project's trades — the second was
 * refused as "already applied". The model now declares the index per trade
 * ({ tradePro, site, tradeName, type }); this script removes the old one and
 * makes sure the new one exists.
 *
 * It only LISTS what it would do, unless you add --apply:
 *
 *   node --env-file=.env.production scripts/applicationIndexPerTrade.js           (dry run)
 *   node --env-file=.env.production scripts/applicationIndexPerTrade.js --apply   (writes)
 *
 * Safe to run twice: the second run finds nothing to change.
 */
import mongoose from 'mongoose';
import { OLD_APPLICATION_INDEX_KEY, APPLICATION_INDEX_KEY, APPLICATION_INDEX_OPTIONS } from '../models/Message.js';

const apply = process.argv.includes('--apply');
if (!process.env.MONGO_URI) { console.error('MONGO_URI not set'); process.exit(1); }

const sameKey = (a, b) => JSON.stringify(a) === JSON.stringify(b);

await mongoose.connect(process.env.MONGO_URI);
try {
  const col = mongoose.connection.db.collection('messages');
  console.log(`Database: ${mongoose.connection.name} — ${apply ? 'APPLYING changes' : 'dry run (nothing is written)'}\n`);
  const indexes = await col.indexes();
  const old = indexes.find((i) => i.unique && sameKey(i.key, OLD_APPLICATION_INDEX_KEY));
  const now = indexes.find((i) => i.unique && sameKey(i.key, APPLICATION_INDEX_KEY));

  console.log(old ? `Old index found: ${old.name} → will be removed` : 'Old index: not there (nothing to remove)');
  console.log(now ? `New index found: ${now.name}` : 'New index: not there → will be created');

  if (apply) {
    if (!now) { await col.createIndex(APPLICATION_INDEX_KEY, APPLICATION_INDEX_OPTIONS); console.log('Created the new index'); }
    if (old)  { await col.dropIndex(old.name); console.log(`Removed ${old.name}`); }
  }
} finally {
  await mongoose.disconnect();
}

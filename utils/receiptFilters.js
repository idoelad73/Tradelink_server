import mongoose from 'mongoose';
import { escapeRegex } from './escapeRegex.js';

// Filters for the two receipts pages (contractor and trade pro).
//
// A receipt keeps the names it was issued with ("denormalized snapshots"), so:
//   • the pickers send IDS — filtering by a company's or project's current name
//     found nothing once it had been renamed;
//   • free text is matched literally. It used to be handed to MongoDB as a
//     pattern: "A+ Electric" and "Tower (Phase 2)" matched nothing, and an
//     unclosed "(" made the request fail with a server error.

/** Query value → an ObjectId to match, a match-nothing filter for a bad id, or undefined when not given. */
export function receiptIdFilter(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) return { $in: [] };
  return new mongoose.Types.ObjectId(value);
}

/** Query value → case-insensitive "contains this text" filter, or undefined when not given. */
export function receiptTextFilter(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().slice(0, 200);
  if (!text) return undefined;
  return { $regex: escapeRegex(text), $options: 'i' };
}

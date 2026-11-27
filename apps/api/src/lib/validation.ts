import { z } from 'zod';
import { normaliseIndianMobile } from './phone.js';

export const Uuid = z.uuid();

export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

export const PatientName = z.string().trim().min(1).max(80);

export const IndianMobile = z
  .string()
  .transform((v, ctx) => {
    const e164 = normaliseIndianMobile(v);
    if (!e164) {
      ctx.addIssue({ code: 'custom', message: 'expected a 10 digit Indian mobile number' });
      return z.NEVER;
    }
    return e164;
  });

export const IdempotencyKey = z.string().trim().min(8).max(100);

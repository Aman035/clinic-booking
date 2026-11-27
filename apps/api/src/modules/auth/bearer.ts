import { AppError } from '../../lib/errors.js';

export function bearerToken(header: string | undefined): string {
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new AppError('UNAUTHORIZED', 'Please sign in');
  return token;
}

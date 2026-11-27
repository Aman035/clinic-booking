import { describe, expect, it } from 'vitest';
import { maskPhone, normaliseIndianMobile } from '../../src/lib/phone.js';

describe('normaliseIndianMobile', () => {
  it.each([
    ['9812345678', '+919812345678'],
    ['98123 45678', '+919812345678'],
    ['+91 98123-45678', '+919812345678'],
    ['919812345678', '+919812345678'],
    ['09812345678', '+919812345678'],
  ])('accepts %s', (input, expected) => {
    expect(normaliseIndianMobile(input)).toBe(expected);
  });

  it.each(['12345', '5812345678', '98123456789', 'abcdefghij', ''])('rejects %s', (input) => {
    expect(normaliseIndianMobile(input)).toBeNull();
  });

  it('masks all but the prefix and last three digits', () => {
    expect(maskPhone('+919812345678')).toBe('+91 98XXXXX678');
  });
});

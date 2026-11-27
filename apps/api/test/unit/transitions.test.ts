import { describe, expect, it } from 'vitest';
import { canTransition } from '../../src/modules/appointments/appointment.service.js';

describe('appointment transitions', () => {
  it('lets a patient confirm or cancel an upcoming booking', () => {
    expect(canTransition('booked', 'confirm', 'patient')).toBe(true);
    expect(canTransition('booked', 'cancel', 'patient')).toBe(true);
    expect(canTransition('confirmed', 'cancel', 'patient')).toBe(true);
  });

  it('keeps clinic-only actions away from patients', () => {
    expect(canTransition('booked', 'check_in', 'patient')).toBe(false);
    expect(canTransition('booked', 'no_show', 'patient')).toBe(false);
  });

  it('does not reopen finished appointments', () => {
    expect(canTransition('cancelled', 'confirm', 'patient')).toBe(false);
    expect(canTransition('completed', 'cancel', 'clinic')).toBe(false);
    expect(canTransition('no_show', 'check_in', 'clinic')).toBe(false);
  });
});

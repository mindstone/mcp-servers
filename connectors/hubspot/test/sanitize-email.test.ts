import { describe, expect, it } from 'vitest';
import { sanitizeEmail } from '../src/modules/accounts/manager.js';

describe('sanitizeEmail parity', () => {
  it('keeps existing filename shape for engineering@example.com', () => {
    expect(sanitizeEmail('engineering@example.com')).toBe('engineering-example-com');
  });
});

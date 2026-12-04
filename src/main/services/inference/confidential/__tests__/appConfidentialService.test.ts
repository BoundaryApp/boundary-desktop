import { afterEach, describe, expect, it } from 'vitest';
import type { ConfidentialService } from '../confidentialService';
import { getAppConfidentialService, setAppConfidentialService } from '../appConfidentialService';

afterEach(() => setAppConfidentialService(null));

describe('app confidential service', () => {
  it('is null until start-up sets it, then gives the service set', () => {
    expect(getAppConfidentialService()).toBeNull();
    const service = {} as ConfidentialService;
    setAppConfidentialService(service);
    expect(getAppConfidentialService()).toBe(service);
  });
});

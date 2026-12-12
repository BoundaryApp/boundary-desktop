import { describe, expect, it } from 'vitest';
import { BOUNDARY_CONTAINERS } from '../assistantStackConstants';
import { buildAssistantUiServiceCards } from '../assistantUiServices';

describe('container catalog', () => {
  it('gives each container its own id and compose service', () => {
    const ids = BOUNDARY_CONTAINERS.map((container) => container.id);
    const services = BOUNDARY_CONTAINERS.map((container) => container.composeService);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(services).size).toBe(services.length);
  });

  it('names every browser card after a container in the catalog', () => {
    const services = new Set<string>(BOUNDARY_CONTAINERS.map((container) => container.composeService));
    const cards = buildAssistantUiServiceCards(() => 'http://example.test/');
    for (const card of cards) {
      expect(services.has(card.id)).toBe(true);
    }
  });
});

import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComposerZoneLineView } from '../ComposerZoneLine';
import { toolRoutes, type WordsZones } from '../composerZones';
import { ZonesHelpSheet } from '../ZonesHelpSheet';

afterEach(cleanup);

const help = () => screen.getByRole('dialog', { name: 'Inside and outside the boundary' });
const section = (name: string) => within(help()).getByRole('region', { name });

describe('the zones help page (boundary zones decision 13)', () => {
  it('renders nothing while closed', () => {
    render(<ZonesHelpSheet open={false} onClose={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('explains the three zones in order, each with its ring, then what Boundary shows and private projects', () => {
    render(<ZonesHelpSheet open onClose={vi.fn()} />);
    const headings = within(help()).getAllByRole('heading', { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual([
      'Inside',
      'At the edge',
      'Outside',
      'What Boundary shows',
      'Private projects',
    ]);
    const ring = (heading: HTMLElement) => heading.querySelector('svg.wb-zone-ring');
    expect(ring(headings[0])?.getAttribute('class')).toContain('is-inside');
    expect(ring(headings[0])?.getAttribute('data-dot')).toBe('true');
    expect(ring(headings[1])?.getAttribute('class')).toContain('is-edge');
    expect(ring(headings[2])?.getAttribute('class')).toContain('is-outside');
    expect(ring(headings[3])).toBeNull();
    expect(ring(headings[4])).toBeNull();
  });

  it('says why level A is inside and why an unknown tool is outside', () => {
    render(<ZonesHelpSheet open onClose={vi.fn()} />);
    expect(section('Inside').textContent).toContain('A confidential provider at level A is inside too, without the dot.');
    const outside = section('Outside').textContent;
    expect(outside).toContain('A tool Boundary doesn’t know counts as outside');
    expect(outside).toContain('the tools add-ons and skills add');
    expect(outside).toContain('Commands are outside');
    expect(outside).toContain('A model a Circle member shares with you is outside');
  });

  it('describes the zone line, crossing lines and What left, which keeps no content', () => {
    render(<ZonesHelpSheet open onClose={vi.fn()} />);
    const items = within(section('What Boundary shows')).getAllByRole('listitem').map((item) => item.textContent);
    expect(items).toEqual([
      expect.stringContaining('it reads Inside the boundary'),
      expect.stringContaining('A turn that stayed inside has no line.'),
      expect.stringContaining('It never holds what was sent'),
    ]);
  });

  it('says the private project floor doesn’t cover tools yet', () => {
    render(<ZonesHelpSheet open onClose={vi.fn()} />);
    expect(section('Private projects').textContent).toContain('It doesn’t cover tools yet');
  });

  it('closes from Done', () => {
    const onClose = vi.fn();
    render(<ZonesHelpSheet open onClose={onClose} />);
    fireEvent.click(within(help()).getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('About zones in the composer popover', () => {
  const words: WordsZones = {
    next: {
      zone: 'outside',
      onThisMac: false,
      destination: 'OpenRouter',
      reason: 'OpenRouter can read what it receives.',
      label: 'OpenRouter · gpt',
      short: 'OpenRouter',
    },
    fallback: null,
  };

  it('closes the popover and opens the help page, which Done closes', () => {
    render(<ComposerZoneLineView words={words} tools={toolRoutes(['read_file'])} toolsEnabled />);
    fireEvent.click(screen.getByRole('button', { name: /Where the next message goes/ }));
    const pop = screen.getByRole('dialog', { name: 'Where the next message goes' });
    fireEvent.click(within(pop).getByRole('button', { name: 'About zones' }));
    expect(screen.queryByRole('dialog', { name: 'Where the next message goes' })).toBeNull();
    expect(help()).toBeTruthy();
    fireEvent.click(within(help()).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

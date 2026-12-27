import '../../../__tests__/asMac';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatCredentialRequestEvent } from '../../../../shared/types/hermesChat';
import { CredentialInterrupt } from '../CredentialInterrupt';

function event(
  overrides: Partial<HermesChatCredentialRequestEvent> = {}
): HermesChatCredentialRequestEvent {
  return {
    rpcRequestId: 'rpc-1',
    sessionId: 'sess-1',
    kind: 'secret',
    envVar: 'GITHUB_TOKEN',
    prompt: 'Needed to open pull requests',
    ...overrides,
  };
}

describe('CredentialInterrupt', () => {
  afterEach(() => cleanup());

  it('asks for a secret with a masked input and sends it on Save', () => {
    const onRespond = vi.fn();
    render(<CredentialInterrupt request={event()} queueSize={1} onRespond={onRespond} />);

    expect(screen.getByText('Secret needed · GITHUB_TOKEN')).toBeTruthy();
    expect(screen.getByText('Needed to open pull requests')).toBeTruthy();
    const input = screen.getByLabelText('GITHUB_TOKEN') as HTMLInputElement;
    expect(input.type).toBe('password');

    const save = screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'ghp_123' } });
    fireEvent.click(save);
    expect(onRespond).toHaveBeenCalledWith({ value: 'ghp_123' });
    expect(input.value).toBe('');
  });

  it('skips on Skip and on Escape', () => {
    const onRespond = vi.fn();
    render(<CredentialInterrupt request={event()} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    fireEvent.keyDown(screen.getByLabelText('GITHUB_TOKEN'), { key: 'Escape' });
    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(onRespond).toHaveBeenNthCalledWith(1, {});
  });

  it('collects a username and password for a site login', () => {
    const onRespond = vi.fn();
    render(
      <CredentialInterrupt
        request={event({
          kind: 'vault.save_login',
          envVar: undefined,
          origin: 'https://github.com',
          site: 'github.com',
        })}
        queueSize={1}
        onRespond={onRespond}
      />
    );
    expect(screen.getByText('Save login · github.com')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Username or email'), { target: { value: 'me' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    expect(onRespond).toHaveBeenCalledWith({ login: { identifier: 'me', password: 'pw' } });
  });

  it('says where the value goes', () => {
    render(
      <CredentialInterrupt
        request={event({ kind: 'vault.unlock_prompt', displayName: '1Password' })}
        queueSize={1}
        onRespond={() => undefined}
      />
    );
    expect(screen.getByText(/goes to 1Password to unlock it for this chat/)).toBeTruthy();
  });
});

describe('CredentialInterrupt: integration keys (ADR 0082 §2)', () => {
  afterEach(() => cleanup());

  const here = (overrides: Partial<HermesChatCredentialRequestEvent> = {}) =>
    event({ envVar: 'EXAMPLE_KEY', keysHere: true, ...overrides });
  const save = () => screen.getByRole('button', { name: /Save|Replace/ }) as HTMLButtonElement;

  it('prefills Used for from helpHost', () => {
    render(<CredentialInterrupt request={here({ helpHost: 'dash.example.com' })} queueSize={1} onRespond={vi.fn()} />);
    expect((screen.getByLabelText('Used for') as HTMLInputElement).value).toBe('dash.example.com');
    expect(screen.getByText('Boundary adds the key only to requests to this site.')).toBeTruthy();
    expect(screen.getByText('The agent gets a stand-in. Boundary keeps the key and adds it to requests to dash.example.com.')).toBeTruthy();
  });

  it('Save is disabled until key and a valid host are filled', () => {
    render(<CredentialInterrupt request={here()} queueSize={1} onRespond={vi.fn()} />);
    expect(screen.getByText('The agent gets a stand-in. Boundary keeps the key and adds it to requests to the site above.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('EXAMPLE_KEY'), { target: { value: 'sk-1' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Used for'), { target: { value: 'https://api.example.com' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Used for'), { target: { value: 'api.example.com' } });
    expect(save().disabled).toBe(false);
  });

  it('sends integrationKey with the bearer placement by default', () => {
    const onRespond = vi.fn();
    render(<CredentialInterrupt request={here()} queueSize={1} onRespond={onRespond} />);
    fireEvent.change(screen.getByLabelText('EXAMPLE_KEY'), { target: { value: 'sk-1' } });
    fireEvent.change(screen.getByLabelText('Used for'), { target: { value: ' API.example.com ' } });
    fireEvent.click(save());
    expect(onRespond).toHaveBeenCalledWith({
      value: 'sk-1',
      integrationKey: { host: 'api.example.com', placement: { kind: 'bearer' } },
    });
  });

  it('sends a header placement with its name', () => {
    const onRespond = vi.fn();
    render(<CredentialInterrupt request={here({ helpHost: 'api.example.com' })} queueSize={1} onRespond={onRespond} />);
    fireEvent.change(screen.getByLabelText('EXAMPLE_KEY'), { target: { value: 'sk-1' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Header' }));
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Header name'), { target: { value: 'Host' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Header name'), { target: { value: 'X-Api-Key' } });
    fireEvent.click(save());
    expect(onRespond).toHaveBeenCalledWith({
      value: 'sk-1',
      integrationKey: { host: 'api.example.com', placement: { kind: 'header', name: 'X-Api-Key' } },
    });
  });

  it('labels the name a parameter for the query placement', () => {
    render(<CredentialInterrupt request={here()} queueSize={1} onRespond={vi.fn()} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Query' }));
    expect(screen.getByLabelText('Parameter name')).toBeTruthy();
  });

  it('Use saved key sends useSaved and no value', () => {
    const onRespond = vi.fn();
    render(<CredentialInterrupt request={here({ savedKey: { host: 'api.example.com' } })} queueSize={1} onRespond={onRespond} />);
    expect(screen.getByText('You saved a key for EXAMPLE_KEY used with api.example.com.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Replace/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use saved key' }));
    expect(onRespond).toHaveBeenCalledWith({ integrationKey: { useSaved: true } });
  });

  it('keys not here: no host field, warning shown, sends value only', () => {
    const onRespond = vi.fn();
    render(<CredentialInterrupt request={event({ envVar: 'EXAMPLE_KEY', keysHere: false, helpHost: 'api.example.com' })} queueSize={1} onRespond={onRespond} />);
    expect(screen.queryByLabelText('Used for')).toBeNull();
    expect(screen.getByText("This stack doesn't run on this Mac, so Boundary can't keep the key from the agent. Code the agent runs could print it.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText('EXAMPLE_KEY'), { target: { value: 'sk-1' } });
    fireEvent.click(save());
    expect(onRespond).toHaveBeenCalledWith({ value: 'sk-1' });
  });
});

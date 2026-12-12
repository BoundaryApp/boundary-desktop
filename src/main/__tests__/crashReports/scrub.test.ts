import { describe, expect, it } from 'vitest';
import { scrubEvent, scrubMessage, type ScrubbableEvent } from '../../crashReports/scrub';

const home = '/Users/sam';

describe('scrubMessage', () => {
  it('replaces the home folder', () => {
    expect(scrubMessage('ENOENT /Users/sam/x', home)).toBe('ENOENT ~/x');
  });

  it('treats the home path literally, not as a pattern', () => {
    expect(scrubMessage('at C:\\Users\\a.b\\x', 'C:\\Users\\a.b')).toBe('at ~\\x');
    expect(scrubMessage('at C:\\Users\\aXb\\x', 'C:\\Users\\a.b')).toBe('at C:\\Users\\aXb\\x');
  });

  it('hides double-quoted text', () => {
    expect(scrubMessage('Hermes replied "my bank pin is 1234"', home)).toBe('Hermes replied […]');
  });

  it('hides single-quoted, backticked and curly-quoted text', () => {
    expect(scrubMessage("bad 'secret' here", home)).toBe('bad […] here');
    expect(scrubMessage('bad `secret` here', home)).toBe('bad […] here');
    expect(scrubMessage('bad “secret” here', home)).toBe('bad […] here');
  });

  it('caps the length at 200 characters', () => {
    const out = scrubMessage('x'.repeat(500), home);
    expect(out).toHaveLength(201);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('scrubEvent', () => {
  it('scrubs exception values and frame paths', () => {
    const event: ScrubbableEvent = {
      exception: {
        values: [
          {
            type: 'Error',
            value: 'read /Users/sam/notes "hello"',
            stacktrace: { frames: [{ filename: '/Users/sam/app/index.js', abs_path: '/Users/sam/app/index.js' }] },
          },
        ],
      },
    };
    const out = scrubEvent(event, home);
    const value = out.exception?.values?.[0];
    expect(value?.value).toBe('read ~/notes […]');
    expect(value?.type).toBe('Error');
    expect(value?.stacktrace?.frames?.[0]).toEqual({ filename: '~/app/index.js', abs_path: '~/app/index.js' });
  });

  it('drops local variables from frames', () => {
    const out = scrubEvent(
      {
        exception: {
          values: [
            {
              stacktrace: {
                frames: [{ filename: 'a.js', vars: { reply: 'chat' }, pre_context: ['x'], context_line: 'y', post_context: ['z'] }],
              },
            },
          ],
        },
      },
      home,
    );
    expect(out.exception?.values?.[0].stacktrace?.frames?.[0]).toEqual({ filename: 'a.js', pre_context: ['x'], context_line: 'y', post_context: ['z'] });
  });

  it('scrubs the top-level message', () => {
    expect(scrubEvent({ message: 'saw "text"' }, home).message).toBe('saw […]');
  });

  it('drops user data and keeps platform contexts and tags', () => {
    const out = scrubEvent(
      {
        user: { id: 'x' },
        extra: { body: 'chat' },
        breadcrumbs: [{ message: 'chat' }],
        request: { url: 'http://x' },
        contexts: { os: { name: 'macOS' }, culture: { locale: 'en' }, app: { app_name: 'B' } },
        tags: { process: 'main' },
      },
      home,
    );
    expect(out.user).toBeUndefined();
    expect(out.extra).toBeUndefined();
    expect(out.breadcrumbs).toBeUndefined();
    expect(out.request).toBeUndefined();
    expect(out.contexts).toEqual({ os: { name: 'macOS' }, app: { app_name: 'B' } });
    expect(out.tags).toEqual({ process: 'main' });
  });

  it('leaves an event with nothing to scrub as it was', () => {
    expect(scrubEvent({ tags: { a: 'b' } }, home)).toEqual({ tags: { a: 'b' } });
  });
});

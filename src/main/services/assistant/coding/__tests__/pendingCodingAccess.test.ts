import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodingAccessRequestEvent } from '../../../../../shared/types/codingFolders';

const broadcast = vi.fn();
let projects: string[] = [];
let roots: string[] = [];

vi.mock('../../../windows', () => ({ broadcast: (...args: unknown[]) => broadcast(...args) }));
vi.mock('../../hermes/hermesProjectStore', () => ({
  getStoredHermesProject: (id: string) => (projects.includes(id) ? { id } : null),
}));
// `runtime-1` is the id `stored-1` runs under.
vi.mock('../../hermes/hermesSessionIds', () => ({
  sameChatId: (a: string, b: string) => a.replace('runtime', 'stored') === b.replace('runtime', 'stored'),
}));
vi.mock('../codingMounts', () => ({ currentCodingRoots: () => roots }));

const {
  holdCodingAccessRequest,
  listCodingAccessRequests,
  resetCodingAccessRequestsForTests,
  settleCodingAccessRequest,
} = await import('../pendingCodingAccess');

function request(partial: Partial<CodingAccessRequestEvent> = {}): CodingAccessRequestEvent {
  return {
    id: 'a1',
    sessionId: 'runtime-1',
    requestId: 'r1',
    hostPath: '/Users/ada/Code/contact-api',
    name: 'contact-api',
    exists: true,
    isGit: true,
    projectId: null,
    projectFolderId: null,
    projectFolderName: null,
    refuseMessage: null,
    ...partial,
  };
}

const listed = (sessionId = 'stored-1') => listCodingAccessRequests(sessionId).map((held) => held.id);

describe('pending coding-access requests (ADR 0028 §9)', () => {
  beforeEach(() => {
    resetCodingAccessRequestsForTests();
    broadcast.mockReset();
    projects = [];
    roots = [];
  });

  it('lists a chat’s requests oldest first, under the id asked with', () => {
    holdCodingAccessRequest(request());
    holdCodingAccessRequest(request({ id: 'a2', hostPath: '/Users/ada/Code/site' }));
    holdCodingAccessRequest(request({ id: 'b1', sessionId: 'runtime-2' }));
    expect(listed()).toEqual(['a1', 'a2']);
    expect(listCodingAccessRequests('stored-1')[0].sessionId).toBe('stored-1');
    expect(listed('runtime-1')).toEqual(['a1', 'a2']);
  });

  it('holds a path once a turn, and not again that turn once answered', () => {
    expect(holdCodingAccessRequest(request())).toBe(true);
    expect(holdCodingAccessRequest(request({ id: 'a2' }))).toBe(false);
    settleCodingAccessRequest('a1');
    expect(holdCodingAccessRequest(request({ id: 'a3' }))).toBe(false);
    expect(listed()).toEqual([]);
    expect(holdCodingAccessRequest(request({ id: 'a4', requestId: 'r2' }))).toBe(true);
    expect(listed()).toEqual(['a4']);
  });

  it('tells every view when a request is answered, once', () => {
    holdCodingAccessRequest(request());
    settleCodingAccessRequest('a1');
    settleCodingAccessRequest('a1');
    expect(broadcast.mock.calls).toEqual([['coding-folders:access-request-cleared', { id: 'a1' }]]);
  });

  it('leaves out a request whose project was removed', () => {
    projects = ['p1'];
    holdCodingAccessRequest(request({ projectId: 'p1' }));
    expect(listed()).toEqual(['a1']);
    projects = [];
    expect(listed()).toEqual([]);
  });

  it('leaves out a request whose folder has been given access since', () => {
    holdCodingAccessRequest(request());
    roots = ['/Users/ada/Code'];
    expect(listed()).toEqual([]);
  });
});

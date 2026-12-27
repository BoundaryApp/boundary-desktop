import '../../../__tests__/asMac';
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { EMPTY_RANKING, QWEN_RANKING, poolBridge } from '../../../__tests__/confidentialFixtures';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import type { CirclesState } from '../../../../../packages/circles/src/shared/types';
import { ProjectInferenceSection } from '../ProjectInferenceSection';
import { patchProjectInference } from '../useProjects';
import { takeInferenceStatus } from '../../../onboarding/inferenceStatus';

const getStatus = vi.fn();
const patchProject = vi.fn();

stubElectronAPI({
  onboarding: {
    getStatus: (...args: unknown[]) => getStatus(...args),
  },
  projects: {
    patch: (...args: unknown[]) => patchProject(...args),
  },
});

const project: HermesProjectRecord = {
  id: 'p1',
  name: 'Job Search',
  hostPath: '/Users/ada/Documents/Job Search',
  containerPath: '/opt/projects/job-search',
  slug: 'job-search',
  kind: 'host-folder',
  inference: { mode: 'inherit' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

/** The section for `project`, saving through the real IPC wrapper; `props` overrides any. */
const sectionElement = (props: Partial<React.ComponentProps<typeof ProjectInferenceSection>> = {}) => (
  <ProjectInferenceSection project={project} connecting={false} patchInference={patchProjectInference} {...props} />
);
/** Renders the footer and opens it, as most tests read the stack inside. */
const renderSection = (props: Partial<React.ComponentProps<typeof ProjectInferenceSection>> = {}) => {
  const view = render(sectionElement(props));
  fireEvent.click(screen.getByRole('button', { name: /^Inference/ }));
  return view;
};

const bothConfigured = {
  configured: true,
  encryptionAvailable: true,
  appDefault: 'local' as const,
  slots: {
    local: {
      configured: true,
      modelId: 'qwen3:14b',
      endpointUrl: 'http://127.0.0.1:11434/v1',
      health: 'reachable' as const,
    },
    openrouter: {
      configured: true,
      modelId: 'anthropic/claude-sonnet-4',
      health: 'reachable' as const,
    },
  },
};

/** The section's stack rows, first to last. */
const stackRows = () =>
  within(screen.getByRole('list', { name: /in order$/ }))
    .getAllByRole('listitem')
    .map((row) => row.textContent);

describe('ProjectInferenceSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStatus.mockResolvedValue(bothConfigured);
    patchProject.mockResolvedValue({
      success: true,
      project: { ...project, inference: { mode: 'local', modelId: 'qwen3:14b' } },
      projects: [{ ...project, inference: { mode: 'local', modelId: 'qwen3:14b' } }],
    });
  });

  describe('footer (ADR 0078 §8)', () => {
    const toggle = () => screen.getByRole('button', { name: /^Inference/ });

    it('starts closed, naming the first model, and opens and closes in place', async () => {
      render(sectionElement());
      await waitFor(() => expect(toggle().textContent).toBe('Inferenceqwen3:14b'));
      // The ring the stack row's pill carries leads the name (inference stack spec decision 14).
      expect(toggle().querySelector('.wb-zone-ring')?.getAttribute('aria-label')).toBe('Inside, on this Mac');
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('button', { name: 'Edit stack' })).toBeNull();
      fireEvent.click(toggle());
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      expect(document.getElementById(toggle().getAttribute('aria-controls') ?? '')).toBeTruthy();
      expect(stackRows()).toEqual(['1qwen3:14bFreeOn this Mac']);
      expect(screen.getByRole('listitem').querySelector('.wb-inf-pill .wb-zone-ring.is-inside')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Edit stack' })).toBeTruthy();
      fireEvent.click(toggle());
      expect(screen.queryByRole('list', { name: /in order$/ })).toBeNull();
    });

    it('names a pinned first model and a private project', async () => {
      render(
        sectionElement({
          project: { ...project, inference: { mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4' } },
        })
      );
      await waitFor(() => expect(toggle().textContent).toBe('Inferenceanthropic/claude-sonnet-4'));
      expect(toggle().querySelector('.wb-zone-ring')?.classList.contains('is-outside')).toBe(true);
      render(
        sectionElement({
          project: { ...project, id: 'p2', inference: { mode: 'local', modelId: 'qwen3:14b', privacyLocalOnly: true } },
        })
      );
      const toggles = screen.getAllByRole('button', { name: /^Inference/ });
      expect(toggles[1]?.textContent).toBe('Inferenceqwen3:14b · Private');
    });

    it('says a private project can’t send with the footer closed', async () => {
      render(
        sectionElement({
          project: {
            ...project,
            inference: { mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4', privacyLocalOnly: true },
          },
        })
      );
      expect(await screen.findByText(/isn’t private, so chats here can’t send/)).toBeTruthy();
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
    });
  });

  it('lists the Chat stack it inherits, and saves its own stack from Edit stack', async () => {
    const onProjectsUpdated = vi.fn();
    renderSection({ patchInference: (id, pin) => patchProjectInference(id, pin, onProjectsUpdated) });
    await waitFor(() => expect(stackRows()).toEqual(['1qwen3:14bFreeOn this Mac']));
    expect(screen.getByText('Chats here use the Chat stack, in order')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back to Chat stack' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stack for this project' });
    // Adding picks a model, then its route, as the Models tab does (inference stack spec decision 14).
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add model' }));
    fireEvent.click(within(sheet).getByRole('button', { name: /^anthropic\/claude-sonnet-4/ }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add to stack' }));
    await waitFor(() => {
      expect(patchProject).toHaveBeenCalledWith({
        projectId: 'p1',
        inference: { mode: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'openrouter' }] },
      });
    });
    expect(onProjectsUpdated).toHaveBeenCalled();
  });

  describe('Private (ADR 0033 §4)', () => {
    const rail = (inference: HermesProjectRecord['inference']) =>
      renderSection({ project: { ...project, inference } });

    it('turns on from a switch that keeps the pin', async () => {
      rail({ mode: 'local', modelId: 'qwen3:14b' });
      await waitFor(() => expect(stackRows()[0]).toMatch(/^1qwen3:14b.*On this Mac$/));
      const toggle = screen.getByRole('switch', { name: /^Private/ });
      expect(document.getElementById(toggle.getAttribute('aria-describedby')!)?.textContent).toMatch(/local model/);
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(toggle);
      await waitFor(() => {
        expect(patchProject).toHaveBeenCalledWith({
          projectId: 'p1',
          inference: { mode: 'local', modelId: 'qwen3:14b', privacyLocalOnly: true },
        });
      });
    });

    it('shows an error when the switch’s pin call rejects, and can be pressed again', async () => {
      patchProject.mockRejectedValueOnce(new Error('IPC gone'));
      rail({ mode: 'local', modelId: 'qwen3:14b' });
      await waitFor(() => expect(stackRows()[0]).toMatch(/^1qwen3:14b.*On this Mac$/));
      const toggle = screen.getByRole('switch', { name: /^Private/ });
      fireEvent.click(toggle);
      expect(await screen.findByText('Could not update the project.')).toBeTruthy();
      expect(toggle.hasAttribute('disabled')).toBe(false);
    });

    it('lets a project’s stack start with a catalog provider', async () => {
      getStatus.mockResolvedValue({
        ...bothConfigured,
        slots: {
          ...bothConfigured.slots,
          'provider:huggingface': { configured: true, modelId: 'Qwen/Qwen3-8B', health: 'reachable' as const },
        },
      });
      rail({ mode: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'provider:huggingface' }] });
      await waitFor(() => expect(stackRows()[1]).toMatch(/^2Qwen\/Qwen3-8B.*Hugging Face$/));
      fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
      const sheet = await screen.findByRole('dialog', { name: 'Stack for this project' });
      fireEvent.click(within(sheet).getByRole('button', { name: 'Move Qwen/Qwen3-8B up' }));
      await waitFor(() => {
        expect(patchProject).toHaveBeenCalledWith({
          projectId: 'p1',
          inference: {
            mode: 'provider:huggingface',
            modelId: 'Qwen/Qwen3-8B',
            fallbacks: [{ slot: 'local', modelId: 'qwen3:14b' }],
          },
        });
      });
    });

    it('says when the stack starts on the cloud, and lets only Local come first', async () => {
      rail({
        mode: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4',
        privacyLocalOnly: true,
        fallbacks: [{ slot: 'local' }],
      });
      expect(await screen.findByText(/anthropic\/claude-sonnet-4 isn’t private, so chats here can’t send/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
      const sheet = await screen.findByRole('dialog', { name: 'Stack for this project' });
      expect(within(sheet).getByText('This project is private, so the first model must be Local.')).toBeTruthy();
      expect(within(sheet).getByText('No private model. Private projects can’t send.')).toBeTruthy();
      fireEvent.click(within(sheet).getByRole('button', { name: 'Move qwen3:14b up' }));
      // The line moves with the order, in the same render (settings spec decision 3).
      expect(within(sheet).getByText('Private projects stop here')).toBeTruthy();
      await waitFor(() => {
        expect(patchProject).toHaveBeenCalledWith({
          projectId: 'p1',
          inference: {
            mode: 'local',
            modelId: 'qwen3:14b',
            privacyLocalOnly: true,
            fallbacks: [{ slot: 'openrouter', modelId: 'anthropic/claude-sonnet-4' }],
          },
        });
      });
    });

    describe('Allow level B (confidential inference spec decision 10)', () => {
      const pool = { slot: 'confidential' as const, modelId: 'qwen' };
      const allowedB = {
        mode: 'local' as const,
        modelId: 'qwen3:14b',
        privacyLocalOnly: true,
        allowConfidentialLevelB: true,
        fallbacks: [pool],
      };
      /** Only level B providers serve qwen: a private project ranks it empty below floor B. */
      const bridge = () => ({
        ...poolBridge(),
        rank: vi.fn(({ privateProject, projectFloor }: { privateProject: boolean; projectFloor?: string }) =>
          Promise.resolve(privateProject && projectFloor !== 'B' ? EMPTY_RANKING : QWEN_RANKING)
        ),
      });

      beforeEach(() => resetIpcStoresForTests());
      afterEach(() => {
        stubElectronAPI({ confidential: { getState: vi.fn(() => new Promise<never>(() => undefined)) } });
        resetIpcStoresForTests();
      });

      it('shows the row with Don’t allow, which turns it off', async () => {
        stubElectronAPI({ confidential: bridge() });
        rail(allowedB);
        expect(await screen.findByText('Level B providers allowed')).toBeTruthy();
        expect(
          screen.getByText('Chats here may use providers whose hardware is checked but whose code in the enclave isn’t.')
        ).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Don’t allow' }));
        await waitFor(() => {
          expect(patchProject).toHaveBeenCalledWith({
            projectId: 'p1',
            inference: { ...allowedB, allowConfidentialLevelB: false },
          });
        });
      });

      it('hides the row while pools are off', async () => {
        rail(allowedB);
        await waitFor(() => expect(stackRows()[0]).toMatch(/^1qwen3:14b.*On this Mac$/));
        expect(screen.queryByText('Level B providers allowed')).toBeNull();
      });

      it('clears it when Private turns off', async () => {
        stubElectronAPI({ confidential: bridge() });
        rail(allowedB);
        fireEvent.click(await screen.findByRole('switch', { name: /^Private/ }));
        await waitFor(() => {
          expect(patchProject).toHaveBeenCalledWith({
            projectId: 'p1',
            inference: { ...allowedB, privacyLocalOnly: false, allowConfidentialLevelB: false },
          });
        });
      });

      it('uses a pool only level B serves, and puts it past the private cut after Don’t allow', async () => {
        const confidential = bridge();
        stubElectronAPI({ confidential });
        const { rerender } = rail(allowedB);
        await waitFor(() => expect(stackRows()[1]).toMatch(/^2Qwen 3\.8 27B.*Confidential · /));
        await waitFor(() => expect(confidential.rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'B' }));
        expect(stackRows()[1]).not.toContain('Not used: this project is private');

        rerender(sectionElement({ project: { ...project, inference: { ...allowedB, allowConfidentialLevelB: false } } }));
        await waitFor(() => expect(stackRows()[1]).toContain('Not used: this project is private'));
        expect(confidential.rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'A' });
        expect(screen.queryByText('Level B providers allowed')).toBeNull();
      });

      it('sends from an inherited stack that starts with a pool while one serves it, as main does', async () => {
        const confidential = bridge();
        stubElectronAPI({ confidential });
        getStatus.mockResolvedValue({ ...bothConfigured, appSharedModel: pool });
        const inherits = { mode: 'inherit' as const, privacyLocalOnly: true, allowConfidentialLevelB: true };
        const { rerender } = rail(inherits);
        await waitFor(() => expect(confidential.rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'B' }));
        await waitFor(() => expect(stackRows()[0]).toMatch(/^1Qwen 3\.8 27B.*Confidential · /));
        expect(stackRows()[0]).not.toContain('Not used: this project is private');
        expect(screen.queryByText(/isn’t private\b/)).toBeNull();

        rerender(sectionElement({ project: { ...project, inference: { ...inherits, allowConfidentialLevelB: false } } }));
        expect(await screen.findByText(/Qwen 3\.8 27B isn’t private, so chats here can’t send/)).toBeTruthy();
      });
    });

    it('sends from a shared model whose provider is marked private', async () => {
      const peer = { slot: 'peer' as const, modelId: 'llama', peer: { circleId: 'c1', providerId: 'bo' } };
      const circlesState: CirclesState = {
        status: 'running',
        displayName: 'Ada',
        snapshot: { identity: 'ada', circles: [] },
        providers: { bo: { private: true, trusted: true } },
        sharing: { models: [], circles: [], paused: false, away: false },
      };
      stubElectronAPI({ circles: { getState: vi.fn().mockResolvedValue(circlesState), onState: () => () => {} } });
      getStatus.mockResolvedValue({ ...bothConfigured, appSharedModel: peer });
      rail({ mode: 'inherit', privacyLocalOnly: true });
      await waitFor(() => expect(stackRows()[0]).toMatch(/llama/));
      expect(screen.queryByText(/isn’t private\b/)).toBeNull();
    });

    it('shows a cloud fallback as not used', async () => {
      rail({
        mode: 'local',
        modelId: 'qwen3:14b',
        privacyLocalOnly: true,
        fallbacks: [{ slot: 'openrouter' }],
      });
      expect(await screen.findByText('Not used: this project is private.')).toBeTruthy();
      expect(screen.queryByText(/can’t send/)).toBeNull();
    });
  });

  it("reorders a pinned project's own stack, and goes back to the Chat stack (ADR 0033 §1)", async () => {
    renderSection({
      project: { ...project, inference: { mode: 'local', modelId: 'qwen3:14b', fallbacks: [{ slot: 'openrouter' }] } },
    });
    await waitFor(() =>
      expect(stackRows()).toEqual(['1qwen3:14bFreeOn this Mac', '2anthropic/claude-sonnet-4Context not knownOpenRouter'])
    );
    expect(screen.getByText('This project’s stack, in order')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit stack' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stack for this project' });
    // Outside a private project the privacy line means nothing here, so it isn't drawn.
    expect(within(sheet).queryByText('Private projects stop here')).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Move anthropic/claude-sonnet-4 up' }));
    await waitFor(() => {
      expect(patchProject).toHaveBeenCalledWith({
        projectId: 'p1',
        inference: { mode: 'openrouter', modelId: 'anthropic/claude-sonnet-4', fallbacks: [{ slot: 'local', modelId: 'qwen3:14b' }] },
      });
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    patchProject.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Chat stack' }));
    await waitFor(() => {
      expect(patchProject).toHaveBeenCalledWith({ projectId: 'p1', inference: { mode: 'inherit' } });
    });
  });

  it('follows an app default changed elsewhere without a project change', async () => {
    renderSection();
    await waitFor(() => expect(stackRows()[0]).toMatch(/^1qwen3:14b.*On this Mac$/));
    // Settings makes OpenRouter the app default and passes on the status main returned.
    await act(async () =>
      takeInferenceStatus({ status: { ...bothConfigured, appDefault: 'openrouter' } })
    );
    expect(stackRows()[0]).toMatch(/^1anthropic\/claude-sonnet-4.*OpenRouter$/);
    expect(getStatus).toHaveBeenCalledTimes(1);
  });
});

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reportRenderError } from '../crashReports';
import { ErrorBoundary } from '../debug/RenderDebug';

vi.mock('../crashReports', () => ({ reportRenderError: vi.fn() }));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('reports the error it catches and shows the fallback', () => {
  const error = new Error('broken screen');
  const Broken = (): React.ReactElement => {
    throw error;
  };
  render(<ErrorBoundary><Broken /></ErrorBoundary>);
  expect(screen.getByText('Something went wrong.')).toBeTruthy();
  expect(reportRenderError).toHaveBeenCalledTimes(1);
  expect(reportRenderError).toHaveBeenCalledWith(error);
});

import React, { useEffect, useState } from 'react';
import { APP_NAME } from '../../shared/buildIdentity';
import type { EngineNotice } from '../../shared/types/engineNotice';
import { formatBytes } from '../../shared/utils/format';
import { useAssistantStackLifecycle } from './assistantStack';
import { THIS_HOST } from './thisHost';

/** `v25.0.0` as `25`, `v2.29.1` as `2.29.1`. */
const shortVersion = (version: string) => version.replace(/^v/i, '').replace(/(\.0)+$/, '');

function engineNoticeCopy(notice: EngineNotice): { title: string; body: string } {
  const title = 'The container engine wasn’t updated';
  switch (notice.kind) {
    case 'engine-offline':
      return { title, body: `${APP_NAME} couldn’t reach the download. Your tools run on the earlier engine, and the next launch tries again.` };
    case 'engine-low-disk':
      return { title, body: `The update needs ${formatBytes(notice.neededBytes)} free on ${THIS_HOST}. Your tools run on the earlier engine, and the next launch tries again.` };
    case 'engine-skipped':
      return { title, body: 'Your tools run on the earlier engine. The next launch tries again.' };
    case 'engine-failed':
      return { title, body: 'The update didn’t finish, so your tools run on the earlier engine. Nothing stored in it changed.' };
    case 'engine-undone':
      return { title: 'The container engine update was undone', body: `The new engine didn’t work, so ${APP_NAME} put the earlier one back with everything in it. It tries again after the next ${APP_NAME} update.` };
    case 'docker-old':
      return { title: 'Your Docker is out of date', body: `Docker Engine ${shortVersion(notice.found)} is older than your tools need. Update Docker to ${shortVersion(notice.needed)} or later.` };
    case 'compose-old':
      return { title: 'Your Docker Compose is out of date', body: `Docker Compose ${shortVersion(notice.found)} is older than ${APP_NAME} needs. Update Docker to get Compose ${shortVersion(notice.needed)} or later.` };
  }
}

/** Closed until the next launch. */
let closed = false;

/** What this launch found about the container engine, once the stack is up. */
export const EngineNoticeCard: React.FC = () => {
  const ready = useAssistantStackLifecycle().phase === 'ready';
  const [notice, setNotice] = useState<EngineNotice | null>(null);
  useEffect(() => {
    if (!ready || closed) return;
    let current = true;
    // Absent in tests that stand in for only part of the preload.
    void window.electronAPI?.assistantStack?.getEngineNotice?.()?.then((next) => {
      if (current) setNotice(next);
    });
    return () => {
      current = false;
    };
  }, [ready]);
  if (!notice || !ready) return null;
  const { title, body } = engineNoticeCopy(notice);
  return (
    <section className="wb-addon-alert" role="alert" aria-labelledby="engine-notice">
      <div className="wb-addon-alert-head">
        <h3 id="engine-notice">{title}</h3>
        <button
          type="button"
          className="wb-addon-alert-later"
          onClick={() => {
            closed = true;
            setNotice(null);
          }}
        >
          Close
        </button>
      </div>
      <p>{body}</p>
    </section>
  );
};

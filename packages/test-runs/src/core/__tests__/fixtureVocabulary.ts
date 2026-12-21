import type { PackageVocabulary } from '../testPackage';

/** A host vocabulary with nothing from any real app, for the package's own tests. */
export const FIXTURE_VOCABULARY: PackageVocabulary = {
  format: 'fixture-package/1',
  actions: ['app.do', 'app.offline', 'app.relaunch', 'logs.collect'],
  stateQueries: ['app.state'],
  events: ['app.event'],
  logFiles: ['app'],
  logsAction: 'logs.collect',
  offlineAction: 'app.offline',
  relaunchAction: 'app.relaunch',
  requiredArgs: { 'app.do': ['thing'], 'logs.collect': ['probes'] },
};

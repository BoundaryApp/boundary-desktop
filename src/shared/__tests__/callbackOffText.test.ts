import { describe, expect, it } from 'vitest';
import { callbackOffText, STACK_ENGINE_KINDS, type StackEngineKind } from '../stackCapabilities';

const cannotReach = (engineKind: StackEngineKind) => callbackOffText({ state: 'off', reason: 'containers_cannot_reach', engineKind });

describe('callbackOffText', () => {
  it('tells a Docker Desktop host to restart Docker Desktop', () => {
    expect(cannotReach('docker-desktop')).toMatch(/can't reach this computer.*Restart Docker Desktop there, then reconnect\./);
  });

  it("says Docker Engine can't reach the host's loopback, with no fix to offer", () => {
    expect(cannotReach('docker-engine')).toMatch(/On Docker Engine, containers can't reach ports on the host's loopback.*no way around that yet\./);
  });

  it('tells a Podman machine host to restart the machine', () => {
    expect(cannotReach('podman-machine')).toMatch(/podman machine stop, then start/);
  });

  it('stays tentative for rootful Podman on Linux', () => {
    expect(cannotReach('podman-rootful')).toMatch(/On rootful Podman on Linux, containers may not reach/);
  });

  it("points rootless Podman at its network mode", () => {
    expect(cannotReach('podman-rootless')).toMatch(/depends on its network mode, and the stack doesn't set that up yet\./);
  });

  it("says when the stack didn't name its engine", () => {
    expect(cannotReach('unknown')).toMatch(/didn't say which container engine it runs on\./);
  });

  it('starts every engine message with the same sentence and names no fix the stack lacks', () => {
    for (const kind of STACK_ENGINE_KINDS) {
      expect(cannotReach(kind)).toMatch(/^The agent stack's containers can't reach this computer through the SSH connection\. /);
      expect(cannotReach(kind)).not.toMatch(/callbacks\.sh|GatewayPorts/);
    }
  });

  it('explains the other off reasons', () => {
    expect(callbackOffText({ state: 'off', reason: 'remote_forwarding_refused' })).toMatch(/refuses forwards back to this computer/);
    expect(callbackOffText({ state: 'off', reason: 'held_elsewhere' })).toMatch(/Another computer holds callbacks/);
  });
});

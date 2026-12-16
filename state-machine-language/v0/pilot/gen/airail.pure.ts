import { defineAirailPure } from './airail.gen.ts';

export const airailPure = defineAirailPure({
  guard: {
    detached: {
      'hubClient/connected'(_s, _ev, next) {
        return next.attached();
      },
    },
    attached: {
      'hubClient/left'(_s, _ev, next) {
        return next.detached();
      },
      'holdsStream.updated'(s, ev) {
        s.holds = ev.holds;
        s.error = null;
      },
      'refreshStatus.ok'(s, ev) {
        s.enabled = ev.enabled;
        s.sessionDeniedDomains = ev.sessionDeniedDomains;
      },
      'refreshStatus.fail'(s, ev) {
        s.error = ev.message;
      },
      holdDecided(s, ev) {
        if (!s.busyHoldIds.includes(ev.holdId)) s.busyHoldIds.push(ev.holdId);
        s.error = null;
      },
      'decideHold.ok'(s, ev) {
        s.holds = ev.holds;
        s.busyHoldIds = s.busyHoldIds.filter((id) => id !== ev.holdId);
      },
      'decideHold.fail'(s, ev) {
        s.holds = ev.holds;
        s.error = ev.message;
        s.busyHoldIds = s.busyHoldIds.filter((id) => id !== ev.holdId);
      },
      domainUnblockClicked(s, ev) {
        if (!s.unblockingHosts.includes(ev.host)) s.unblockingHosts.push(ev.host);
      },
      'unblockDomain.ok'(s, ev) {
        s.sessionDeniedDomains = ev.sessionDeniedDomains;
        s.unblockingHosts = s.unblockingHosts.filter((h) => h !== ev.host);
      },
      'unblockDomain.fail'(s, ev) {
        s.error = ev.message;
        s.unblockingHosts = s.unblockingHosts.filter((h) => h !== ev.host);
      },
    },
    properties: {
      'failed unblock never removes the host from sessionDeniedDomains'(before, after, ev) {
        if (ev.type !== 'unblockDomain.fail') return true;
        if (before.guard.state !== 'attached' || after.guard.state !== 'attached') return true;
        return after.guard.sessionDeniedDomains.length === before.guard.sessionDeniedDomains.length;
      },
      'decideHold ok or fail always clears holdId from busyHoldIds'(_before, after, ev) {
        if (ev.type !== 'decideHold.ok' && ev.type !== 'decideHold.fail') return true;
        if (after.guard.state !== 'attached') return true;
        return !after.guard.busyHoldIds.includes(ev.holdId);
      },
    },
  },
  views: {
    banner: (s) => ({
      enabled: s.enabled,
      holds: s.holds,
      sessionDeniedDomains: s.sessionDeniedDomains,
      busyHoldIds: s.busyHoldIds,
      unblockingHosts: s.unblockingHosts,
      error: s.error,
    }),
  },
});

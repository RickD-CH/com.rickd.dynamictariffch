'use strict';

const { localized } = require('../../lib/ems/reasons');
const { protocolWidget } = require('../../lib/WidgetData');

module.exports = {

  async getProtocol({ homey }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) return { ems: false };
      const r = ems.runner;
      return protocolWidget({
        cfg: ems.getConfig(),
        consumerEvents: r ? r.consumerEvents : [],
        batteryEvents: r ? r.batteryEvents : [],
        hwEvents: r ? r.hwEvents : [],
        fuseEvents: r ? r.fuseEvents : [],
        sunEvents: r ? r.sunEvents : [],
        chargerEvents: ems.chargerLog ? ems.chargerLog.events : [],
        chargeSessions: r && r.chargeLog ? r.chargeLog.sessions.slice(-40) : [],
        tz: homey.clock.getTimezone(),
      });
    });
  },

};

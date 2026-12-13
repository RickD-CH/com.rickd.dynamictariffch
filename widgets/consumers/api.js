'use strict';

const { localized } = require('../../lib/ems/reasons');
const { consumersWidget } = require('../../lib/WidgetData');

module.exports = {

  async getConsumers({ homey }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) return { ems: false };
      return consumersWidget({
        shadow: ems.getShadow(), consumerCurrent: ems.runner ? ems.runner.consumerCurrent : [], tz: homey.clock.getTimezone(), refCheck: ems.refCheckResult(),
        slots: ems.runner ? ems.runner.prices.getSlots() : [],
      });
    });
  },

  async postStart({ homey, body }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) throw new Error('Energiemanagement nicht bereit');
      await ems.startProgramNow(body && body.id);
      return { ok: true };
    });
  },

  async postStartModule({ homey, body }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) throw new Error('Energiemanagement nicht bereit');
      return ems.startModuleNow(body && body.module);
    });
  },

  async postPause({ homey, body }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) throw new Error('Energiemanagement nicht bereit');
      await ems.setModulePaused(body && body.module, body && body.paused === true);
      return { ok: true };
    });
  },

  async postCarSolarOnly({ homey, body }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) throw new Error('Energiemanagement nicht bereit');
      // Schalter «Nur Solar» an = Netz nachladen aus
      await ems.setCarGridCharge(!(body && body.on === true));
      return { ok: true };
    });
  },

  async postCarTomorrowOff({ homey, body }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) throw new Error('Energiemanagement nicht bereit');
      await ems.setCarTomorrowOff(body && body.on === true);
      return { ok: true };
    });
  },

  async postCarChargeNow({ homey, body }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) throw new Error('Energiemanagement nicht bereit');
      await ems.setChargeNow(body && body.on === true);
      return { ok: true };
    });
  },

  async postArm({ homey, body }) {
    return localized(homey, async () => {
      const ems = homey.app && homey.app.ems;
      if (!ems || !ems.hasDevice()) throw new Error('Energiemanagement nicht bereit');
      await ems.setProgramArmed(body && body.id, body && body.on === true, null, body && body.startAt);
      return { ok: true };
    });
  },

};

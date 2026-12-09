'use strict';

const { getPriceDevice } = require('../../lib/PriceDevice');

// The price device chosen in the settings (default: the first paired innostrom device).
function firstDevice(homey) {
  return getPriceDevice(homey);
}

module.exports = {

  async getCost({ homey }) {
    const device = firstDevice(homey);
    if (!device) return { paired: false };
    return { paired: true, name: device.getName(), ...device.getCostOverview() };
  },

};

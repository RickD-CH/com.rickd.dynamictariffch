'use strict';

/**
 * Welches Preis-Gerät (Treiber `innostrom`) gilt für das EMS, die Widgets, den Zählerleser und die
 * Einstellungsseite, wenn es mehrere gibt (z. B. ein Gerät mit API-Token und eines mit Anmeldung beim
 * Netzbetreiber für denselben Messpunkt). Die Wahl steht in der App-Einstellung `price_device_id`
 * (= `data.id` des Geräts). Ohne Wahl oder bei einem gelöschten Gerät gilt wie bisher das erste Gerät.
 */

const SETTING_KEY = 'price_device_id';

function deviceId(device) {
  try {
    const data = device && device.getData && device.getData();
    return data && data.id !== undefined && data.id !== null ? String(data.id) : null;
  } catch (err) {
    return null;
  }
}

/** Das gewählte Gerät, sonst das erste, sonst null. */
function pickPriceDevice(devices, selectedId) {
  const list = Array.isArray(devices) ? devices : [];
  if (selectedId) {
    const hit = list.find((d) => deviceId(d) === String(selectedId));
    if (hit) return hit;
  }
  return list[0] || null;
}

/** Auswahlliste für die Einstellungsseite: `mode` ist 'oauth' (Anmeldung) oder 'token' (API-Token). */
function listPriceDevices(devices) {
  return (Array.isArray(devices) ? devices : []).map((d) => {
    let oauth = false;
    try { oauth = !!(d.getStoreValue && d.getStoreValue('oauth')); } catch (err) { /* Token-Gerät */ }
    return { id: deviceId(d), name: d.getName ? d.getName() : String(deviceId(d)), mode: oauth ? 'oauth' : 'token' };
  });
}

function allPriceDevices(homey) {
  try {
    return homey.drivers.getDriver('innostrom').getDevices();
  } catch (err) {
    return [];
  }
}

/** Das geltende Preis-Gerät der App. */
function getPriceDevice(homey) {
  return pickPriceDevice(allPriceDevices(homey), homey.settings.get(SETTING_KEY));
}

module.exports = {
  SETTING_KEY, deviceId, pickPriceDevice, listPriceDevices, allPriceDevices, getPriceDevice,
};

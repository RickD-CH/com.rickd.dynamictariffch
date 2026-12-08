<!-- DRAFT, not yet posted (08.12.2026). Before posting: read the live thread https://community.homey.app/t/160031 first and adjust (0.3.1 store status, test link). -->

## Update 0.3.2: log widget, solar forecast adjusted during the day

0.3.1 is now live in the store, thanks for the patience. 0.3.2 is a small update that goes to Athom's review now (test version: <add test link>).

**What changes**
- **New widget "Log":** the energy management log on your dashboard, grouped by day, newest first. Filter by area (EV, battery, devices, hot water, main fuse, sun), "switching only", and per device. Each widget can start with its own filter.
- **Solar forecast adjusted during the day:** if the sun is clearly stronger or weaker than forecast by 10:30, the rest of today is planned with the corrected value. The log shows one entry per day when this applies, for example "sun 53 % of the forecast, rest of the day 4.2 → 2.2 kWh". On the last 17 days the average error of the rest-of-day forecast dropped from 58 % to 33 %. On by default, switch in the settings (solar forecast, correction factor).
- **EV charger log:** waiting states (for example "battery first") are no longer listed while no car is plugged in.
- **Program devices:** Auto switches off when you start the device by hand; the default wait is 8 hours; a switched-off device shows "not available".
- **Hot water delay:** the hot water program can now start in the cheap hours while the setpoint is lowered (before, the lowered setpoint made the water count as warm enough).

Feedback welcome!

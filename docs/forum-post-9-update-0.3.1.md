<!-- DRAFT, not yet posted (05.12.2026). Before posting: read the live thread https://community.homey.app/t/160031 first and adjust (0.3.0 store status, test link). -->

## Update 0.3.1: prices via the new API, calmer battery

0.3.0 is now live in the store, thanks for the patience. 0.3.1 is a small update that is in review at Athom now.

**What changes**
- **New price API (v3):** the app now fetches prices from the new Innostrom API v3, because the previous version is switched off in 2027. Nothing changes for you: token and metering point number stay the same.
- **Home battery:** charges more calmly in the cheapest quarter-hours (no top-up for 1 %, no short hold for a tiny gain).
- **Heat pump:** SG Ready and the hot water setpoint no longer get in each other's way.

Smaller fixes: the price fetch no longer repeats every 15 minutes before 16:05, the log now shows SG Ready, the hot water program and delaying the hot water, and the nightly cost backup runs only once per night.

Feedback welcome!

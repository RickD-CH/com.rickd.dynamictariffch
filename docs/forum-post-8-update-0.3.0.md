<!-- Live text of the community thread https://community.homey.app/t/160031 (post 8), copied on 2026-12-03. Keep this file in sync with the forum: read the live post first, then edit. -->

## Update 0.3.0 (test version): energy management

The biggest update so far – and fully optional. Without switching anything on, the app works exactly as before.

**Test version:** [install the test version](https://homey.app/a/com.rickd.dynamictariffch/test/) – the store version follows after Athom's review.

**New: energy management (EMS)**
- **Home battery:** charges from the grid only when the price gap pays for losses **and battery wear** (minimum gain per kWh), holds the charge for expensive hours.
- **EV charger:** solar surplus in amp steps with 1/3-phase switching, «charge now», departure plan with target charge level – or a fixed energy per departure if the car does not report its level.
- **Main fuse protection:** watches every phase, throttles the EV charger, switches off loads if a phase stays overloaded.
- **Heat pump:** SG Ready on sunshine, hot water program at cheap prices.
- **Appliances:** dishwasher, washing machine, tumble dryer, dehumidifier, e-bike – «Start now» or «Auto» (sun or cheapest block).
- Commands go through the new trigger «The energy management gives a command» and your own Flows; ready-made recipes in the settings.
- Off by default, dry run first, a live switch per area.

**Also new**
- Three widgets: Energy plan, House connection, Consumers (now six in total).
- New «Outlook» tab and «Set up» split into General / Price app / EMS.
- Important events in the timeline (switchable), anonymised diagnostics with the events of the last 48 hours.
- App name is now «Swiss Dynamic Tariff & EMS».

All details: settings guide in [post 2](https://community.homey.app/t/160031/2), energy management in [post 3](https://community.homey.app/t/160031/3). Feedback welcome!

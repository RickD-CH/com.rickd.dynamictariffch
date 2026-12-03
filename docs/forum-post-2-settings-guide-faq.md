<!-- Live text of the community thread https://community.homey.app/t/160031 (post 2), copied on 2026-12-03. Keep this file in sync with the forum: read the live post first, then edit. -->

# Settings guide and FAQ – prices and costs (v0.3.0)

This post covers the price part of the app. The optional energy management has its own post ([post 3](https://community.homey.app/t/app-pro-swiss-dynamic-electricity-tariff-15-minute-prices-for-innostrom-swisspower-tariffs/160031/3)).

## 1. Pairing

1. Add a device: **Swiss Dynamic Tariff & EMS → Innostrom dynamic tariff**.
2. Enter your **metering point number** and the **API token** from your grid operator.
3. Done. The app fetches today's and (if already published) tomorrow's prices right away.

A **403 error** means the token **or** the metering point number is wrong – check both.

## 2. Device settings (gear icon on the device)

| Setting | What it does | Default |
|----|----|----|
| Metering point number, API token | Access to your prices. The token is stored as a password and never logged. | – |
| Environment | Production (your real prices) or test (sample prices, not your tariff). | Production |
| Price used for Flows | Total price (energy + grid + levies), energy only or grid only. | Total price |
| Fallback price (CHF/kWh) | Used when there is no price for the current quarter-hour (e.g. API down). 0 = none. | 0 |
| Price level thresholds | Very cheap / cheap / expensive / very expensive as % of the daily average. | 75 / 90 / 110 / 125 % |
| Displayed values | Cost values, battery analysis and feed-in price on the device: automatic, always or never. | Automatic |

## 3. App settings (Settings → Apps → this app)

Tabs: **Today**, **Outlook**, **Costs**, **Set up**. «Set up» has three parts: **General**, **Price app** and **EMS** (energy management, see [post 3](https://community.homey.app/t/app-pro-swiss-dynamic-electricity-tariff-15-minute-prices-for-innostrom-swisspower-tariffs/160031/3)).

**Set up → Price app**

* **General – VAT (%)**: the API delivers prices excl. VAT. The VAT is added for all displays, Flow cards and the cost analysis. 0 = prices excl. VAT.
* **General – Advanced: feed-in in the dynamic tariff**: feed-in is valued like the reference tariff by default; optionally with the feed-in price of the API.
* **Reference tariff**: your previous standard tariff in Rp./kWh incl. VAT, for the cost comparison. Enter it directly or let the calculator work it out from the lines of your bill. Add a new period when your tariff changes. Optional fixed-cost difference.
* **Meter readings**: choose your meters (grid import and export, battery charge and discharge, single consumers such as an EV or heat pump) and the app reads them itself. Alternatively report them with the Flow cards «Report … counter». The first reading only sets the baseline.
* **Hourly prices for an external EMS**: format of the JSON list in the cards «Get today's / tomorrow's hourly prices»: unit (Rp./kWh or CHF/kWh), with or without VAT, decimals. Applies to these two cards only.
* **Battery (for the shadow calculation)**: capacity, power, efficiency and charge range for the battery potential in the Costs tab.
* **Monitoring**: warns when reported meter readings stop arriving (threshold in hours, optional timeline message).
* **Test Flows**: fires the triggers «day summarised» and «meter readings stopped arriving» so you can test your Flows.

**Set up → General**

* **Appearance**: automatic, light or dark (settings page only).
* **Manage data**: backup (every night at 03:30, export as text, never contains the token) and cleaning up test data, single days or consumers. Prices and the reference tariff are always kept.

**Today / Costs**
Current price and level, today in numbers, status of prices and meters, «Report a problem: copy diagnostics», costs and savings per day with charts, battery potential (shadow calculation, controls nothing).

## 4. When are prices fetched?

* At start of the app and when you change the access settings.
* Daily at **16:05** for tomorrow. If tomorrow is not published yet, the app tries again every 15 minutes until 23:45.
* Manually with the Flow card **«Reload prices now»**.
* An empty tomorrow before about 16:00 is normal, not an error. The trigger **«No prices for tomorrow yet at 18:30»** tells you if they are late.

## 5. Widgets (price part)

* **Electricity price**: today's and tomorrow's prices as a chart, optional grid import overlay.
* **Price list**: hourly prices for today and tomorrow, cheapest block of the day and from now.
* **Electricity costs**: costs and savings compared with your reference tariff.

## 6. Flow cards (price part)

**When**: price changed, rises above / drops below, cheapest block begins, tomorrow's prices are available, no prices for tomorrow yet at 18:30, the day has been summarised, meter readings stopped / are arriving again.
**And**: price is below, price level is, among the cheapest / most expensive, now in the cheapest block, meter readings are missing.
**Then**: find the cheapest block (today, from now, within the next hours), get today's / tomorrow's hourly prices, reload prices now, report meter counters.

## 7. Example Flows

* **Dishwasher in the cheapest 3 hours**: Then «Find the cheapest block from now» (3 h) → use the start time token to schedule the start.
* **Boiler only when cheap**: When «price changed» And «price level is very cheap» → switch on.
* **Daily message**: When «the day has been summarised» → send yesterday's costs and savings.

## FAQ

[details="Which utilities?"]
Any Swiss utility that offers its dynamic tariff via InnoStrom (Swisspower). In 2027 these include AEW (Classic Dynamic from 1 January 2027), IB Brugg, Energie Thun, Alpen Energie Meiringen, EW Höfe and Elektra Aettenschwil; ewb, ESB and EnBAG are running pilot projects.

[/details]

[details="Are the prices incl. VAT?"]
The API delivers prices excl. VAT. Enter your VAT under Set up → Price app → General; it is then added everywhere.

[/details]

[details="Why are there 92 or 100 quarter-hours on some days?"]
Daylight saving time. The app handles it; never assume 96 slots in your own Flows.

[/details]

[details="Tomorrow's prices are missing."]
Normal before about 16:00. The app keeps trying until 23:45. If they are still missing at 18:30, the trigger «No prices for tomorrow yet at 18:30» fires.

[/details]

[details="I get a 403 error."]
Token or metering point number wrong. Check both, then save the device settings again.

[/details]

[details="Which price do the Flow cards use?"]
The one chosen in the device setting «Price used for Flows» (total price by default), with your VAT.

[/details]

[details="What does the test environment show?"]
Sample prices that are not your tariff. They vary through the day and can even be negative. Use it only to check the connection; the cheapest-block logic needs your real prices.

[/details]

[details="Where do I get the token?"]
From your grid operator (customer portal or customer service).

[/details]

[details="How do I feed an external energy management system?"]
Use «Get today's / tomorrow's hourly prices» and set the format under Set up → Price app → Hourly prices for an external EMS.
[/details]

[details="How is feed-in valued?"]
By default like your reference tariff, so it does not change the comparison. Under Set up → Price app → General → «Advanced: feed-in in the dynamic tariff» you can use the feed-in price of the API instead.

[/details]

[details="My cost data is gone after removing the device."]
Restore it from the nightly backup (Set up → General → Manage data) or from an exported text.

[/details]

[details="Where do I report a problem?"]
App settings → Today → «Report a problem: copy diagnostics» → «Create diagnostics» → «Copy», and paste the text in this thread. It is anonymised and never sent automatically.
[/details]

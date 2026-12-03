<!--
Draft: extra FAQ entries for the settings guide (post 2). Same [details] format as the existing FAQ.
Not posted yet. Pick the ones you want.
-->

[details="Where do I get the metering point number and the token?"]
Your grid operator provides both when you sign up for its dynamic tariff. If you only want to try the app, use the public test credentials (see Pairing); you then get sample prices that are not your tariff.
[/details]

[details="The Costs tab / widget shows nothing, why?"]
The app does not read your meters by itself. It needs a Flow that reports cumulative kWh counters (see "Cost comparison: how the numbers get in"). The first report only sets the baseline, so costs appear from the second report on. Also check that you entered a reference tariff.
[/details]

[details="How often should I report the meter readings?"]
Every 15 minutes is ideal, at least hourly. After a long pause the increase is attributed to the last hour, so the quarter-hour prices are only used for that one hour.
[/details]

[details="Which counter do I pick for the battery and the consumers?"]
Always a cumulative value in kWh that keeps counting up: total charged energy and total discharged energy for the battery, the total energy counter for a consumer such as an EV or a heat pump. Not the power in W and not a "today" value, which resets at midnight.
[/details]

[details="What happens with negative prices?"]
They are handled like any other price: the price shows as negative, the Flow cards and thresholds work with them, and the cost comparison counts import at a negative price as income and export at a negative price as a cost (shown in a separate note).
[/details]

[details="Does the app control my battery or my EV?"]
No. The app only provides prices, Flow cards and the cost comparison. The battery analysis is a read-only calculation of what an optimal charging plan would have brought, with perfect foresight inside the charge range you set (default 5 to 90 %). Treat it as an upper bound, not a promise.
[/details]

[details="Can I use several metering points?"]
You can add several devices and use them in Flows. The widgets, the app settings page and the cost comparison show the first device only for now.
[/details]

[details="How do I start over with the cost data?"]
App settings, Settings tab, "Manage data": delete single days or a consumer, reset the meter baselines (for example after replacing a meter) or delete all cost data. Every delete needs a second click, and price data and the reference tariff are always kept.
[/details]

[details="The widget does not update."]
Widgets poll the app once a minute. A new price shows up at the start of the next quarter-hour. If a widget stays empty, open the app settings once: the app reloads missing prices by itself.
[/details]

[details="How do I back up my cost data? What happens if I remove the device?"]
From version 0.2.3 the app backs up the cost data every night at 03:30 and when you remove the device, in the app settings (it survives re-adding the device). If the new device has no cost data, the Costs tab offers to restore it. You can also export the backup as text (App settings, Settings tab, "Manage data", "Backup") and import it later or on another Homey. The token is never part of a backup.
[/details]

[details="What does the Status card in the app overview show? When does the app warn me?"]
The Status card (under the live values) shows when prices were last fetched and when the next fetch is planned, how many quarter-hours are available for today and tomorrow, the last error, and when each reported meter reading last arrived. If you report meter readings from a Flow and they stop arriving for longer than the threshold (App settings, "Monitoring", default 1 hour), the card turns amber, the capability "Meter readings missing" switches on and, if enabled, a message goes to the timeline (once per incident). Only meters you have reported at least once are monitored; if you do not report any, you never get a warning. Set the threshold to 0 to switch monitoring off.
[/details]

[details="What does the battery efficiency mean?"]
For every full day the app computes the best possible battery benefit (an optimal charging plan with perfect foresight, inside your battery's charge range) and compares it with what your real day achieved. Efficiency is the share you reached, from 0 to 100 %. Days with almost nothing to gain are ignored. It is an estimate: the meters change coarsely, so a day can even beat the plan. The app only shows the numbers, it controls nothing. You can also get them as device values (device settings, "Battery analysis values") and in the daily summary trigger.
[/details]

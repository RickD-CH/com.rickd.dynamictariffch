<!-- Live text of the community thread https://community.homey.app/t/160031 (post 1), copied on 2026-12-03. Keep this file in sync with the forum: read the live post first, then edit. -->

# Swiss Dynamic Tariff & EMS – 15-minute prices for InnoStrom/Swisspower tariffs (AEW Classic Dynamic & more)

Brings the 15-minute prices of Swiss dynamic electricity tariffs into Homey, via the InnoStrom API from Swisspower. Works with AEW Classic Dynamic (from January 2027) and any other utility on the same platform. In 2027 these include AEW, IB Brugg, Energie Thun, Alpen Energie Meiringen, EW Höfe and Elektra Aettenschwil; ewb, ESB and EnBAG are running pilot projects. Since 0.3.0 it also has an **optional energy management (EMS)** that runs your home on the cheapest quarter-hours and your own solar power – see [post 3](https://community.homey.app/t/app-pro-swiss-dynamic-electricity-tariff-15-minute-prices-for-innostrom-swisspower-tariffs/160031/3) for details.

https://homey.app/de-ch/app/com.rickd.dynamictariffch/

**Test version (0.3.0):** [install the test version](https://homey.app/a/com.rickd.dynamictariffch/test/)

## What can it do?

**Prices**

* Current, next and all 15-minute prices for today and tomorrow (CHF/kWh or Rp./kWh, with or without VAT)
* Price level, rank of the current quarter-hour, cheapest block today and from now on
* Tomorrow's prices usually arrive in the afternoon; a trigger tells you when

**Dashboard widgets (6)**

* Electricity price, price list, electricity costs
* Energy plan, house connection and consumers (with the energy management)

**Cost comparison**

* Choose your meters (or report them from Flows) and see costs, savings and the battery benefit compared with your previous tariff

**Energy management (optional, off by default)**

* Home battery: charge from the grid only when it pays off, including battery wear
* EV charger: solar surplus or the cheapest quarter-hours until departure, with main fuse protection
* Heat pump: SG Ready on sunshine, hot water program at cheap prices
* Appliances: dishwasher, washing machine, tumble dryer, dehumidifier, e-bike in the cheapest block or on solar surplus
* Everything starts as a dry run that only calculates; you switch each area to live yourself

**Flow cards (56):** When 19, And 15, Then 22

## Setup

1. Install the app and add the device **«Innostrom dynamic tariff»**.
2. Enter your **metering point number** and the **API token** from your grid operator. A 403 error means one of the two is wrong.
3. Optional: open the app settings for VAT, cost comparison and units.
4. Optional energy management: add the device **«Energy management»** from the same app

Settings guide and FAQ: [post 2](https://community.homey.app/t/160031/2) · Energy management: [post 3](https://community.homey.app/t/160031/3)

## About this app

Developed and tested in my own home. Free and open source: [GitHub](https://github.com/RickD-CH/com.rickd.dynamictariffch).

## Problems

Please open the app settings → **Today** → **«Report a problem: copy diagnostics»** → «Create diagnostics» → «Copy», and paste the text here or in a GitHub issue – it is anonymised and nothing is sent automatically.

## Support the development

If the app saves you money: [PayPal](https://paypal.me/RickDch) | [Buy Me a Coffee](https://buymeacoffee.com/4PbyFwTpqD)

![image|444x369](upload://lgLEz2mqtbvun1QYaPoDnnGYSkv.png)

![image|443x500](upload://oUs2zqOAqi3NUn07dedGhO5hFhF.png)

![image|444x312](upload://oU3jmg79BpyDraSXLxtcSJNUEfm.png)

![image|500x500](upload://mmUCdyD9mVLDNExTQvoNdWTgcT0.png)

![image|281x500](upload://98qzMw4RCogKD6OEcvmu3qddkAZ.jpeg)

![image|543x372](upload://kps6lRfWSIoAhAAc8HLbdAdKBsw.png)

![image|444x369](upload://lgLEz2mqtbvun1QYaPoDnnGYSkv.png)

![image|443x500](upload://oUs2zqOAqi3NUn07dedGhO5hFhF.png)

![image|444x312](upload://oU3jmg79BpyDraSXLxtcSJNUEfm.png)

![image|500x500](upload://mmUCdyD9mVLDNExTQvoNdWTgcT0.png)

![image|281x500](upload://98qzMw4RCogKD6OEcvmu3qddkAZ.jpeg)

![image|543x372](upload://kps6lRfWSIoAhAAc8HLbdAdKBsw.png)

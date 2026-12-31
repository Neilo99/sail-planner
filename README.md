# Lelystad sailing wind

A go or no-go dashboard for a novice crew sailing from Deko Marina, Lelystad. It rates each of the next 48 hours green, orange or red, and keeps itself up to date: live wind masts every 2 minutes, lake posts every 5, the forecast every 10, and your own wind instrument every 5 seconds.

It is a planning aid, not a safety system.

## Plan ahead

Choose when you would leave and how long you would sail, or tap one of the green daylight windows. The large panel then judges that trip. Use 12, 24 or 48 hours to zoom the chart. Live readings only affect the next six hours, so look again on the day.

## Compare weather models

KNMI's model sets the colours. Under **Do other weather models agree?** the page shows Météo-France, DWD, the UK Met Office and ECMWF beside it, rated with the same rules, and notes when any is less favourable for your trip. They never change the colour. They refresh every hour. An hour without gust data is not rated.

## Put it on GitHub

1. In the repository, open **Settings > Pages**. Under **Build and deployment**, choose **Deploy from a branch**, then `main` and `/ (root)`.
2. Open **Actions** and check that **Update lake readings** has run. If it has not, choose **Run workflow**.
3. Open `https://YOUR-NAME.github.io/YOUR-REPO/` and add it to your phone's home screen.

The repository must be public for the lake posts and wave heights to load.

## Run it on your laptop

You need [Node.js](https://nodejs.org) 20 or later and an internet connection, such as a phone hotspot.

On Windows, double-click `start-windows.bat`. The dashboard opens in your browser. On any system you can also run:

```bash
node local.mjs
```

Then open http://localhost:8080. If the connection drops, the last forecast stays in use for up to 6 hours, with a note saying how old it is. Your wind instrument keeps working without internet.

## Add your wind instrument

SeaTalkNG carries NMEA 2000 data, which a laptop cannot read without a gateway. Use either:

* **A Wi-Fi or Ethernet gateway that outputs NMEA 0183** over UDP or TCP. Look up the address and port in its settings.
* **A [Signal K](https://signalk.org) server**, which also supports USB gateways.

On Windows, set the option once in `start-windows.bat`. Otherwise add it to the command:

```bash
node local.mjs --udp 2000
```

```bash
node local.mjs --tcp 192.168.4.1:PORT
```

```bash
node local.mjs --signalk http://localhost:3000
```

Choose **Boat position** in the app to include the instrument in the colour.

A masthead sensor measures apparent wind, which includes the boat's own motion. The app needs speed and course from a GPS on the network, and preferably a heading sensor, to work out the true wind. Without them it ignores the instrument rather than show a wrong figure. It uses a 10-minute mean and 3-second gusts, the same way buoys and forecasts report, and starts after 2 minutes of data.

## The rules

| | Green | Orange | Red |
|---|---|---|---|
| Steady wind | 8 to 14 kn | under 8, or 14 to 17 kn | 17 kn or more |
| Gusts | under 18 kn | 18 to 22 kn | 22 kn or more |
| E, SE, S, SW | yes | | |
| W | | always | |
| NW to NE | | up to 12 kn | above 12 kn |

* A live reading above 15 kn, or gusts above 18 kn, makes the next three hours at least one colour worse.
* If the measured wind direction gives a worse colour than the forecast direction, it counts for the next three hours. So 13 kn measured from the north is red even if the forecast says southeast.
* If the lake is windier than forecast, the difference is added to the next six hours, fading out.
* Calm readings never improve a colour. Missing data never gives a green.
* A possible squall makes an hour at least orange and a likely one makes it red. The tick box under **Squalls** leaves them out. With no recent squall forecast the page says so.
* Setting the KNMI marine forecast to **Steady 5 or more** turns the next 24 hours red. The setting clears at midnight.

All limits are at the top of `rules.js`. After changing any file of the page, run both of these. The first makes sure browsers pick up the new version:

```bash
npm run stamp
```

```bash
npm test
```

## Where the data comes from

* **Forecast:** KNMI's model through [Open-Meteo](https://open-meteo.com/), for the harbour and a point 8 km out on the IJsselmeer. The windier of the two counts. The comparison models come from the same service. [MET Norway](https://www.met.no/) is the backup; it has no gusts, so it cannot give a green.
* **KNMI masts:** [Buienradar.nl](https://www.buienradar.nl), every 10 minutes, with gusts.
* **Lake posts and waves:** [Rijkswaterstaat](https://waterinfo.rws.nl/), typically 20 to 40 minutes behind. Its service refuses calls from web pages, so a GitHub Action collects it. GitHub often starts scheduled jobs late, and can pause them after 60 days without activity in the repository. The laptop version collects it directly.

* **Squalls and NAVTEX:** the GitHub Action **Update squalls and NAVTEX** runs `scripts/notices` and puts the results in the `notices` branch. `squalls.py` reads DWD's 2 km model from Open-Meteo's public archive and KNMI's colour-code warnings. `notices.py` reads KNMI's marine bulletin and the Dutch NAVTEX messages from [PA2OHH](https://www.qsl.net/pa2ohh/)'s amateur receiver log, which can miss or garble messages. A failed read keeps the last file, and the page shows its age. The squall limits were set on 88 days from October to December 2026, so summer is untested.

Readings within 10 km count. If no lake station within 10 km reports wind, the nearest one within 25 km is added and labelled. The same goes for gusts. From Deko Marina this is the normal situation: Trintelzand is 11 km away and the Houtribdijk mast 13 km.

The rain radar is [Buienradar.nl](https://www.buienradar.nl)'s and the wind map is [Windy.com](https://www.windy.com)'s, both for non-commercial use. They are shown for information and never change the colour.

In **Boat position** mode, your position rounded to about 1 km is sent to the forecast service, Buienradar and Windy.

## Copyright

© 2026 Neilo99. All rights reserved. The weather data and maps belong to their sources.

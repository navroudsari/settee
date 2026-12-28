<p align="center"><img src="art/logo.png" alt="Settee" width="280"></p>

<p align="center"><b>Live TV from your HDHomeRun, properly at home on a Samsung TV.</b></p>

<p align="center">
<a href="https://github.com/navroudsari/settee/actions/workflows/build.yml"><img src="https://github.com/navroudsari/settee/actions/workflows/build.yml/badge.svg" alt="Build"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache%202.0-blue.svg" alt="Licence: Apache 2.0"></a>
</p>

![The TV guide: the live picture fades into the listings](docs/images/guide.jpg)

Settee is a free, open-source app that plays live TV from an [HDHomeRun](https://www.silicondust.com/) network tuner on Samsung (Tizen) TVs, with a full guide, pause and rewind, and two channels side by side. There is no server to run: the TV plays the tuner's stream itself.

> **Early release (0.9), unofficial and unsupported.** Settee is a personal hobby project, not made, endorsed or supported by SiliconDust, Samsung, Freeview, TMDB or anyone else named here. It comes **as is, with no warranty, and you use it at your own risk**: please read the [Disclaimer](#disclaimer) before installing.

## Will it work for me?

| You need | |
|---|---|
| **A Samsung TV from 2022 or later** | Tizen 6.5 or newer. Two pictures at once need a 2023 or later TV (Tizen 7) |
| **An HDHomeRun tuner** | On the same network as the TV, with an aerial or cable connected |
| **A computer, once** | To install the app. It isn't in Samsung's app store |

It has been tested on **one setup only**: a 2024 Samsung Frame (QE43LS03D, Tizen 9) with an HDHomeRun CONNECT DUO on UK Freeview. Other TVs, tuners and countries may or may not work. Reports of what does are very welcome.

## What you get

### Pause, rewind and replay

![The player bar over the picture](docs/images/player-bar.jpg)

Pause live TV, go back over it, and catch up again. By default the last 30 seconds are always there, and longer pauses are saved to a USB stick, or briefly to the TV if you choose. Red replays the last 10 seconds in slow motion.

### Two channels at once

![Two channels side by side, the second with subtitles](docs/images/side-by-side.jpg)

Watch two channels side by side or picture-in-picture. One has the sound; the other shows its subtitles, so you can follow both.

### Something good on tonight

![On tonight: programmes starting soon](docs/images/on-tonight.jpg)

A few days of listings, free from SiliconDust for HDHomeRun owners. See what's starting soon, browse by genre, search by title and set reminders.

### Quick to get around

| Channel list | Channel strip |
|---|---|
| ![The channel list over the picture](docs/images/channel-list.jpg) | ![The channel strip at the bottom of the picture](docs/images/channel-strip.jpg) |
| Left while watching: everything on now, with favourites and radio | Up or Down while watching: see what's on elsewhere without leaving |

### Make it yours

| Eight themes | Radio |
|---|---|
| ![Choosing a theme in Settings](docs/images/themes.jpg) | ![The radio screen](docs/images/radio.jpg) |
| Changed live, with the picture still playing | A now-playing screen in place of a black picture |

**Also:** Freeview subtitles in a clearer style, a parental lock with a PIN, HD and SD copies listed once, a sleep timer, live signal strength, and film details and ratings with your own TMDB key. The [user guide](docs/GUIDE.md) covers all of it.

<sub>Screenshots are of the real app. The channels, programmes, logos and pictures in them are invented, and the subtitles are mocked up.</sub>

## Install

You do this once, from a computer on the same network. The TV has to be in Developer Mode, and a separate free tool signs the app for your TV.

1. **Download** `Settee.wgt` from the [latest release](https://github.com/navroudsari/settee/releases/latest).
2. **Turn on Developer Mode on the TV.** Find your computer's IP address (on a Mac: System Settings → Network). On the TV, open **Apps**, scroll to the very bottom, open **App Settings**, and there enter **1 2 3 4 5**. Turn **Developer mode** on, enter the computer's IP address, then restart the TV fully by holding the power button until the Samsung logo appears.
   <br>No number keys? Use the 123/colour button's on-screen pad, or the remote in the SmartThings phone app.
3. **Install [Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung)** on the computer. It is a third-party open-source tool, not part of this project and not reviewed by us.
4. **Open it and let it find the TV.** Sign in with your Samsung account when asked; that creates a signing certificate for your TV.
5. Choose **Custom WGT File**, pick `Settee.wgt`, and install.

Settee then appears in the TV's Apps list. The certificate expires after a while; when it does, install again the same way. To remove Settee, uninstall it like any other app.

The download is unsigned because Samsung TVs only accept apps signed for that one TV. `SHA256SUMS.txt` in the release lets you check the file. To build it yourself, or install with Samsung's own tools, see [Development](docs/DEVELOPMENT.md).

## First run

The app looks up your tuner through SiliconDust's discovery service. If that fails (VPN on the router, separate VLAN/guest Wi-Fi), it asks for the tuner's IP. Find that in the HDHomeRun app or your router's device list. Giving the tuner a fixed IP / DHCP reservation is worth doing.

If no channels appear, run a scan: Settings (⚙ on the player bar) → Tuner & advanced → **Scan for channels** (or use the HDHomeRun app on a phone or PC).

**The keys to know:**

| Press | While watching |
|---|---|
| **OK** | Player bar, then OK again to pause. Hold OK for the guide |
| **Up / Down** | See what's on other channels |
| **Left** | Channel list. Left again for the guide |
| **CH + / −** | Change channel |
| **Back** | Close what's open. Twice to leave Settee |

Every key and screen is in the [user guide](docs/GUIDE.md). Something not working? See [Troubleshooting](docs/GUIDE.md#troubleshooting).

## Privacy and security

There is no Settee server, account, analytics or telemetry. The app talks only to:

| Destination | When | What is sent |
|---|---|---|
| Your tuner (local network) | Always | Channel list and stream requests |
| SiliconDust (`ipv4-api.hdhomerun.com`, `api.hdhomerun.com`, `img.hdhomerun.com`) | Finding the tuner; guide download about once a day; channel logos (from the addresses in the guide data) | Your public IP (as with any request) and the tuner's `DeviceAuth` token |
| TMDB | Only if you add a TMDB key | Your public IP, your key, and the titles being looked up: films across the whole guide in the background, series as they're shown. Posters load from image.tmdb.org |

Things to know:

- **The TMDB key is stored unencrypted in the app's storage on the TV.** Anyone with developer access to the TV could read it. Use a key made just for this, and revoke it if you sell or give away the TV.
- **The phone-setup page uses plain HTTP on your home network** for the few minutes it is open, so the key you paste crosses your Wi-Fi unencrypted. Don't use it on a network you don't trust.
- Apart from that phone-setup page, the background service listens only on 127.0.0.1 and answers only the app: it rejects requests from web pages (by Host, Origin and Referer), control calls need a random secret the app hands it at each launch, and video and subtitle images are served only with the current session's random id. It keeps no keys: one pasted on the phone-setup page is handed to the app and dropped.
- Found a security problem? Please report it privately via the repository's **Security → Report a vulnerability** page rather than a public issue (see [SECURITY.md](SECURITY.md)).

## Disclaimer

**No warranty.** This software is provided "as is", without warranty of any kind, express or implied, including but not limited to merchantability, fitness for a particular purpose and non-infringement. To the fullest extent permitted by law, the author and contributors accept no liability for any claim, loss or damage of any kind arising from its use, including (without limitation) damage to or malfunction of a TV, tuner, USB stick or other equipment, wear of storage, loss of data, loss of service, voided warranties, or charges from any third-party service. The full terms are in [LICENSE](LICENSE). Nothing here limits rights you have by law that cannot be excluded.

**You install and use it at your own risk.** In particular:

- **Sideloading.** Installing needs Samsung's Developer Mode, which is meant for app developers. Check what your TV's warranty and Samsung's terms say before using it. A firmware update can stop the app working at any time.
- **Storage wear.** The 30 s always kept for rewinding are held in RAM, which doesn't wear. Longer pauses and rewinds write video to a USB stick, or to the TV's built-in storage only if you choose it. Flash storage wears out with writing. The app has limits to reduce this (see [Pause and rewind](docs/GUIDE.md#pause-and-rewind)), but they are best-effort and not a guarantee. The TV's own storage is only used if you choose it (Settings → Rewind & replay → Save to); choose USB stick or Don't save, or set Rewind to Off, if this worries you.
- **Third-party services.** Guide data, discovery and ratings depend on services run by others, each with its own terms, which you are responsible for following. Any of them can change or be withdrawn, and the app may then stop working. No support or updates are promised.
- **Parental lock.** A convenience, not a safety guarantee. It relies on ratings from the guide and TMDB, which are often missing or wrong, and unrated programmes are not blocked. Don't rely on it as your only control.
- **Guide data and ratings** can be incomplete or wrong.
- **Your legal responsibilities.** You are responsible for using this lawfully where you live. That includes holding any licence needed to watch live TV (in the UK, a TV Licence), and local rules on recording or otherwise processing broadcasts. The rewind buffer is a temporary, personal time-shift copy that the app deletes (if a USB stick is pulled out or the power fails first, the leftover is deleted when Settee next starts with that stick in, or records to it); the app has no feature to keep, export or share recordings and does not remove or bypass any copy protection or encryption. Use it only with a tuner and aerial/cable service you are entitled to use, for your own private viewing. Showing TV in public or to paying customers (for example in a pub or shop) needs extra licences that this app does not give you.

This is not legal advice.

## Trademarks and affiliation

Settee is an independent project. It is **not affiliated with, authorised, sponsored or endorsed by** any of the companies below, and their names are used only to say what the app works with:

- HDHomeRun is a registered trademark of Silicondust USA, Inc.
- Samsung, The Frame, One Connect, SmartThings and SolarCell are trademarks of Samsung Electronics Co., Ltd. Tizen is a trademark of The Linux Foundation.
- Freeview is a trademark of DTV Services Ltd.
- Age ratings are shown for information, as given by the guide or TMDB. Settee is not connected with the BBFC or any other ratings body and doesn't use their symbols.
- This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.
- "QR Code" is a registered trademark of DENSO WAVE INCORPORATED.

Channel logos are not part of this project: the app loads them at run time from SiliconDust's guide data, and they belong to their broadcasters. So that they can be read on a dark screen, some are shown in plain white; those copies stay on the TV. All other trademarks belong to their owners.

## Credits

- Guide data, device discovery and channel logos: SiliconDust's HDHomeRun services, used as its [XMLTV documentation](https://info.hdhomerun.com/info/dvr:xmltv) describes for third-party apps. Portions of the guide data are copyright Gracenote or its providers.
- Film and series details, posters and age ratings: [TMDB](https://www.themoviedb.org/). This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.
- Logo, app icon and splash image: generated with Grok (xAI).
- QR code encoder: QRCode for JavaScript by Kazuhiko Arase (MIT). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The same licence, credits and disclaimer are on the TV under Settings → Tuner & advanced → **About & legal**.

## Contributing and security

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md), and [Development](docs/DEVELOPMENT.md) for how the app works. Report security problems privately as described in [SECURITY.md](SECURITY.md).

## Licence

Settee's own code is released under the [Apache License 2.0](LICENSE): you may use, change and redistribute it, including commercially (the services it can talk to have their own terms, and TMDB's rule out commercial use without its agreement), provided you keep the licence and the [NOTICE](NOTICE) file, and mark the files you changed. The licence grants no rights to the name "Settee" (section 6): please give a modified version you distribute a different name, and don't suggest it comes from or is endorsed by the author. The Settee logo, app icon and splash image were generated with Grok (xAI) and are not covered by the licence (all rights the author has in them are reserved): copies of Settee itself may keep them, modified versions must use their own. The bundled TMDB logo belongs to TMDB and is used only for the attribution TMDB requires. Contributions are accepted under the same licence (section 5). The bundled QR code encoder keeps its own licence: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

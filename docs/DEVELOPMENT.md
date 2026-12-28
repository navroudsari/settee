# Development

How Settee works, how to build and install it from source, and how releases are made. To contribute, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## How it works

```
TV app ──HTTPS──▶ ipv4-api.hdhomerun.com/discover   → tuner's local IP
       ──HTTP───▶ http://<tuner>/discover.json       → model, tuner count, DeviceAuth
       ──HTTP───▶ http://<tuner>/lineup.json         → channels + stream URLs
       ──HTTPS──▶ api.hdhomerun.com/api/xmltv        → guide, about once a day
AVPlay ──HTTP───▶ http://<tuner>:5004/auto/v<ch>     → live MPEG-TS
```

Files:

| Path | What |
|---|---|
| `app/config.xml` | Tizen manifest and privileges |
| `app/index.html`, `app/css/style.css` | UI |
| `app/js/app.js` | Main app logic (ES5) |
| `app/js/xmltv.js`, `ratings.js`, `qrcode.js` | Guide parsing, TMDB age ratings, QR code for phone setup |
| `app/js/keys.js`, `app/js/keys.local.js` | Empty key placeholder (committed); your own build-time TMDB key (git-ignored, optional) |
| `app/service/` | Background service (Node): rewind buffer, MPEG-TS segmenter, HD sound and picture fixes, DVB subtitle decoder, phone setup page |
| `scripts/package.sh`, `build.sh` | Unsigned packaging; Tizen CLI sign and install |
| `.github/workflows/build.yml` | CI build and release |

You can open `app/index.html` in a desktop browser for UI testing (keyboard arrows, Enter, Esc, digits); video only plays on the TV.

**What the background service needs.** Two pictures at once need Tizen 7 (2023 TVs). Saving pauses to a USB stick or the TV needs the TV's built-in Node.js to be 18.15 or newer; with an older one, pause keeps only the last 30 s. Settings → Tuner & advanced → Stream info shows a TV's versions.

## Building the package

No `.wgt` files are kept in this repository. They are built by GitHub Actions from the source:

- **Releases:** download `Settee.wgt` from the [latest release](https://github.com/navroudsari/settee/releases/latest). `SHA256SUMS.txt` lets you check the download.
- **Any commit:** open the [Build workflow](https://github.com/navroudsari/settee/actions/workflows/build.yml), pick a run, and download the `Settee-wgt` artifact (needs a GitHub login; GitHub keeps these for 90 days).
- **Build it yourself:** `scripts/package.sh` (needs `zip`, `node` and `shasum` or `sha256sum`) writes the package to `dist/`. A `.wgt` is just a zip of the `app` folder.

The package is **unsigned**. Samsung TVs only install packages signed with a certificate tied to your Samsung account and your TV, so the installer signs it for you in the next step. Nobody can hand you a ready-signed package that works on your TV.

## Installing with Samsung's tools

The README's way (Apps2Samsung) is the simplest. This one uses Samsung's VS Code extension.

1. Turn on Developer Mode on the TV, as in the [README](../README.md#install).
2. In VS Code, install the **Tizen TV** extension (`code --install-extension tizensdk.tizentv`). If it offers to install the Tizen SDK/CLI, accept.
3. Open the `app` folder in VS Code.
4. Command palette → **Tizen TV: Run Certificate Manager** → create a **Samsung** certificate profile (TV, sign in with your Samsung account; your TV's DUID is added when it's connected).
5. Set `tizentv.targetDeviceAddress` (TV IP) and `tizentv.hostPCAddress` (computer IP) in VS Code settings.
6. **Tizen TV: Build Signed Package**, then **Tizen TV: Launch Application**. The package packs the `app` folder as it is, including `app/js/keys.local.js` if you have one: keep it for your own TV and don't share it.

If the `tizen` and `sdb` command-line tools are on your PATH, `./build.sh <TV_IP> <certificate_profile>` builds, signs, installs and launches in one go, writing `dist/Settee-local.wgt`. It is for installing on your own TV: it skips the checks of `scripts/package.sh`, leaves out `LICENSE.txt`, `NOTICE.txt` and `THIRD_PARTY_NOTICES.md`, and includes `app/js/keys.local.js` if you have one, so share only packages built by that script.

## Releasing (maintainers)

1. Bump `version` in `app/config.xml`.
2. Commit, then tag with the same number and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. The Build workflow checks the tag matches the manifest, packages the app and publishes a GitHub Release with `Settee.wgt` and `SHA256SUMS.txt` attached.

# Third-party notices

Settee's own code is licensed under the Apache License 2.0 (see `LICENSE` and `NOTICE`). The component below is bundled in the
app package and keeps its own licence. This file and the licence texts it refers to are
included in every `.wgt` built by `scripts/package.sh`.

## QRCode for JavaScript — `js/qrcode.js` in the package (`app/js/qrcode.js` in the source)

- Copyright (c) 2009 Kazuhiko Arase. <http://www.d-project.com/>
- Licence: MIT. Full text in the header of that file.
- Taken from the copy vendored in [qrcode-terminal](https://github.com/gtanner/qrcode-terminal)
  (Apache-2.0, text in `licenses/Apache-2.0.txt` in the package, `app/licenses/` in the source) and wrapped in a small module loader so it
  runs in the TV's browser engine.
- "QR Code" is a registered trademark of DENSO WAVE INCORPORATED.

## TMDB logo — `img/tmdb.svg` in the package (`app/img/tmdb.svg` in the source)

- The TMDB logo, unchanged, from TMDB's logos and attribution page. It belongs to TMDB and is
  **not** covered by Settee's Apache License. It is shown only for the attribution TMDB's API
  terms require (About, and the age ratings key screen).

## Settee's own artwork

- `art/logo.png`, `app/icon.png` and `app/img/splash.jpg` were generated with Grok (xAI) for this
  project. They are not covered by the Apache License: all rights the author has in them are
  reserved (see `NOTICE`).

## Services the app can talk to (no code bundled)

The app contains no SDKs or code from these companies. It calls their public HTTP APIs, and each
user is bound by that service's own terms:

- SiliconDust HDHomeRun (tuner HTTP API, device discovery, XMLTV guide data; portions of the guide
  data are copyright Gracenote or its providers)
- TMDB (optional age ratings and programme details, with a key the user supplies; its free keys are
  for non-commercial use). This application uses TMDB and the
  TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.

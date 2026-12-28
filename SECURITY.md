# Security policy

## Reporting a problem

Please **don't open a public issue** for a security problem. Report it privately on GitHub:
this repository's **Security** tab → **Report a vulnerability**.

Include what you found, how to reproduce it, the app version (Settings → Tuner & advanced → About & legal)
and your TV model or Tizen version if relevant.

This is a hobby project maintained in spare time, so there is no guaranteed response time. I aim to
acknowledge a report within two weeks and will credit you in the fix unless you'd rather not be named.

## Supported versions

Only the latest release gets fixes.

## Scope

In scope: the app and its background service (`app/`), and the build scripts.

Out of scope: SiliconDust, Samsung, TMDB or other third-party services and devices. Report those to
their owners. Don't test against tuners, TVs or networks that aren't yours.

## Known limitations

These are by design and documented in the README (*Privacy and security*):

- The TMDB key is stored unencrypted in the app's storage on the TV.
- The phone-setup page uses plain HTTP on the local network while it is open.

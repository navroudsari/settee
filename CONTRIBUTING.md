# Contributing

Thanks for helping. Bug reports, fixes and small focused improvements are welcome. For a big change,
open an issue first so we can agree the approach.

## Licence of contributions

Settee is licensed under the [Apache License 2.0](LICENSE). By submitting a contribution you
agree it is licensed under the same terms (section 5 of the licence). Please also sign off each commit
under the [Developer Certificate of Origin](https://developercertificate.org/) to confirm you have the
right to submit it:

```sh
git commit -s -m "Fix subtitle position in side by side"
```

This adds a `Signed-off-by: Your Name <email>` line. GitHub's no-reply address is fine.

Please don't submit:

- code copied from projects whose licence isn't compatible with Apache 2.0 (for example GPL);
- API keys, tokens or signing certificates: `app/js/keys.js` stays empty, and your own key goes in the git-ignored `app/js/keys.local.js`;
- channel logos, broadcast screenshots or recordings, or other content you don't own.

If you add third-party code, keep its licence and copyright notice, and add it to
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [NOTICE](NOTICE).

## Code

- The TV app (`app/js`) is ES5: no `let`, arrow functions, classes or modules.
- The background service (`app/service`) runs on the TV's built-in Node.js with no dependencies: Node 18 on recent TVs, older on some Tizen 6.5/7 TVs. Keep to what Node 18 supports, and check that anything newer exists before using it (see how `fs.statfsSync` is handled).
- New source files start with:

  ```js
  // SPDX-License-Identifier: Apache-2.0
  // Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
  ```

- Build with `scripts/package.sh` (or `./build.sh <TV_IP> <profile>` to install on a TV; see
  [Development](docs/DEVELOPMENT.md)) and say in the pull request which TV model or Tizen version you tested on.

## Security problems

Don't open a public issue: see [SECURITY.md](SECURITY.md).

## Name

The licence grants no rights to the name "Settee" (Apache-2.0 section 6). Forks are welcome;
please give a fork you distribute a different name. The logo, icon and splash image are not under
the licence (all rights reserved, see [NOTICE](NOTICE)), so a modified version must use its own
artwork. Please also change the Tizen IDs in `app/config.xml` (the `widget` id,
`tizen:application` id and package), so it can be installed alongside Settee.

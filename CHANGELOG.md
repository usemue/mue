# Changelog

What changes for people who run or use Mue, newest first. Versions follow [Semantic Versioning](https://semver.org):
while the first number is 0, the second one goes up for a change that needs something from you.

## 0.1.1 (2026-12-29)

- Bump markdown-it from 14.3.3 to 15.2.1 in /apps/mue
- Bump the minor group across 1 directory with 4 updates
- Take no outside pull requests: ideas go to discussions, issues are reproducible bugs
- Devin adapter: leads and channel work on Devin

## 0.1.0 (2026-12-29)

The first public release of Mue:

- The server, web app, `mue` CLI and agent wrapper (`apps/mue`).
- The Android walk app (`apps/mue-phone`), as a self-signed APK until it is on Google Play.
- The voice hub (`apps/mue-voice`).

If you ran Mue before this release:

- The server listens on its own machine only. Set `MUE_HOST` before you upgrade if other machines reach it directly
  ([Self-hosting](apps/mue/docs/self-hosting.md#let-other-machines-reach-it)).
- The `type` of an API error is now `https://usemue.com/problems/<code>`. The `code` beside it has not changed: match on
  that.

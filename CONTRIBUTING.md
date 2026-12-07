# Contributing

Thanks for looking. The recorder is developed in GMAN's main repository, where it is also tested against the GMAN
gateway, and changes reach this repository as pull requests: each one with a description, passing CI on Node 22, 24
and 26, and a merge into `main`. Nothing is pushed to `main` directly.

- **Bugs and questions:** open an issue using the bug report form. Include `gman doctor --verbose` output.
- **Support for another coding agent:** open a feature request saying which agent and how it exposes events (hooks,
  OpenTelemetry, logs). Agents are added as adapters in `packages/gman-activity-core/src/adapters/`.
- **Security problems:** don't open an issue; follow [SECURITY.md](SECURITY.md).
- **Code changes:** open an issue first so we can agree on the approach. Pull requests are welcome for discussion and
  review; an accepted change is applied upstream and arrives here in a pull request that credits you as co-author.

Please follow the [code of conduct](CODE_OF_CONDUCT.md).

# Security policy

## Supported versions

Security fixes go to the latest release of the current major version, and the major tag (`v1`)
moves to it. Pin a full commit SHA if you want to review every update before it reaches your CI.

## Reporting a vulnerability

Report vulnerabilities privately through
[GitHub security advisories](https://github.com/judeallred/carpool-action/security/advisories/new).
Please do not open a public issue for a security problem.

## Design notes

- **Command injection.** Unit names are interpolated into the `run` action's command, so both
  actions reject any name outside `[A-Za-z0-9][A-Za-z0-9._:@/+=-]*`. Validation happens before any
  command runs.
- **Permissions.** `plan` reads history with the token you give it and needs only `actions: read`.
  `run` uploads one small artifact with the runner's own artifact token and needs no extra
  permissions.
- **Untrusted history.** Timing records from earlier runs are parsed strictly. A malformed record is
  skipped with a warning; it cannot inject units, because the unit list comes from your inputs, not
  from history.
- **Bundles.** `dist` and `run/dist` are built from source by `pnpm run build`, and CI fails if
  the committed bundles differ from a fresh build.

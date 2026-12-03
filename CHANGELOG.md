# Changelog

All notable changes are recorded here. The project follows [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- `plan` action: resolves units from a list or `package.json` scripts, reads timing history from
  earlier runs, and packs units into groups that minimize billed increments under a duration cap.
- `run` action: runs a group's units one after another, keeps going after a failure, records
  timings as an artifact, and warns when a group bills more than planned.

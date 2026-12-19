# Changelog

## [Unreleased]

### Added

- Vim-style literal search and replace on the last 20 messages via `s/find/replace`.

## [4.3.2] - 2026-12-18

### Fixed

- Karma actions in EdgyNet no longer leak to Matrix.

## [4.3.1] - 2026-12-18

### Fixed

- Doesn't respond to commands sent before the bot was online. 

## [4.3.0] - 2026-12-18

### Added

- Matrix support.
- DM routing for private replies in Matrix.

### Changed

- Guard IRC-only moderation and channel commands (`kick`, `kickban`, `nick`, `inviteon`) on non-IRC networks.

## [4.2.0] - 2026-12-16

### Added

- Warnings survive reboots and each warning expires after 24hrs.
- Auto-removes bans from warnings after a 24hr period. If the bot is down or
  not connected to the network at the time then the bot will remove expired bans
  when it comes back online.
- Added generic link preview text on IRC.
  
### Changed

- Inform user they can use `cmds` when an unknown command is entered.

### Fixed

- Kickban user after the intended 3 strikes.
- `auth` messages the user again instead of pinging every authorised user in the channel.

## [4.1.0] - 2026-12-15

### Added

- `timezones` now includes `kualalumpur`, `kl` and `malaysia` aliases.
- `bite` command. You can now bite another user.
- `coinflip` flips a coin and gives heads or tails.
- If the nick defined in the env file is in use it will fall back to the backup nick set in the same file.

### Changed

- The description for `karma` has been clarified with a clearer example.

### Fixed

- The `slap` command now correctly processes all words after the user.

## [4.0.1] - 2026-12-12

### Fixed

- Fixed prefix behaviour.

## [4.0.0] - 2026-12-12

### Added

- Persistent per-channel and per-server custom prefixes stored in `./assets/prefixes.json` and loaded on startup.
- Allowlist validation restricting custom prefixes to `+`, `=`, `?`, `!`, `.`, and `,` via `validatePrefix` and rejecting extra arguments in `prefix`.

### Changed

- Runtime command parsing and responses resolve the active prefix per channel/server via `activePrefix`.
- Command usage and help definitions reference `defaultPrefix`, while error and permission messages use `activePrefix`.

### Fixed

- Resolved missing `prefix` variable `ReferenceError`s and ensured trivia/karma handlers run before command prefix evaluation on both IRC and Discord.
- Fixed the `args.length` typo in `kickban`.

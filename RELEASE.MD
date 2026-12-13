# Release Checklist

Use this checklist when cutting a release from `develop` to `main`.

## 1. Review & Prepare on `develop`

- [ ] Switch to `develop` and ensure your working tree is clean:
  ```bash
  git switch develop
  git pull origin develop
  git status
  ```

[ ] Review all entries under ## [Unreleased] in CHANGELOG.md and determine the Semantic Version bump:

MAJOR (X.0.0): Breaking changes to commands, configuration, or user workflows.

MINOR (x.Y.0): New user-facing features or commands (backwards-compatible).

PATCH (x.y.Z): Bug fixes and minor adjustments (backwards-compatible).

[ ] Test the bot locally on develop to confirm everything works as expected.

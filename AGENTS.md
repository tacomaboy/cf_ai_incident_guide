# Notes for Codex

Project notes and conventions live in CLAUDE.md, and the design in docs/DESIGN.md.

## Code Review Rules

### Names are identities

This demo has no sign-in, so a "Posting as" name is taken as given: whoever posts as "Sam" is Sam (decided 2026-12-03, #37). A production system would tie names to signed-in user ids, which is out of scope.

- Don't flag name spoofing or impersonation, or a name variant (case, spacing, emoji, "Sam" vs "Sam Lee", nicknames) that matches the wrong person or fails to match the right one. Matching across spellings is best effort.
- Do flag a name check that is missing where the design requires one (only the person named may confirm a role), and a crash or error caused by a name.

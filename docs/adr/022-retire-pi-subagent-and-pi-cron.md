# 022. Retire pi-subagent and pi-cron

- **Status:** accepted
- **Date:** 2026-11-16

The original decision removed `@henryqw/pi-subagent` and `@henryqw/pi-cron` from the active workspace. Both moved to `deprecated/`. Archives are excluded from workspace execution, tests, and publishing. At retirement, npm marked every existing version as deprecated.

At retirement, direct delegation moved to `npm:billion-context` and `acp_delegate`. Scheduled jobs remain archived. The installer does not remove the retired packages, because there is no replacement install.

## Restore Pi Subagent

On 2026-12-04, Pi Subagent returned to `extensions/` for development and measurement. Version 30 restores the public package and installer entry. Pi uses `delegate_task` for native workers. Older registry versions retain their retirement warnings. Pi Cron remains archived.

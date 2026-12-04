# 022. Retire pi-subagent and pi-cron

- **Status:** accepted
- **Date:** 2026-11-16

The original decision removed `@henryqw/pi-subagent` and `@henryqw/pi-cron` from the active workspace. Both moved to `deprecated/`. Archives are excluded from workspace execution, tests, and publishing. npm deprecation is already applied for every published version.

At retirement, direct delegation moved to `npm:billion-context` and `acp_delegate`. Scheduled jobs remain archived. The installer does not remove the retired packages, because there is no replacement install.

## Local Pi Subagent development

On 2026-12-04, Pi Subagent returned to `extensions/` as a private workspace for development, tests, and measurement. The package uses native Pi workers. Keep its existing npm versions deprecated. The installer and release workflow exclude the private workspace. Pi Cron remains archived.

# Choose a config field policy

Choose the failure behavior before adding a user setting. An optional field can use a safe default. A default that redirects writes, sends secrets elsewhere, or removes a limit must disable the affected feature. Keep repair available while that feature is disabled.

Use the [store API and repair examples](../../packages/pi-config-store/README.md). The [safety decision](../adr/004-extension-config-safety.md) explains how invalid settings affect users. The [ownership decision](../adr/018-extension-config-homes.md) distinguishes hand-edited config from generated state.

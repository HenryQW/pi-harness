# Pi 1Password

## Terms

| Term | Meaning |
| --- | --- |
| Pi host | Computer where the Pi session runs. |
| Approval Mac | Mac where signed native `op` runs under 1Password desktop integration. |
| Approval terminal | Normal Secure Shell (SSH) pseudo-terminal opened or reused by Pi on the Approval Mac. 1Password owns its authorization lifetime. |
| Approval target | The macOS Pi host or a saved Herdr machine selected by the user. |
| Secret reference | An `op://` identifier that native `op` resolves to a secret value. |
| Action grant | Root-protected Mac-local policy that binds a name to an account, secret reference, and HTTPS destination. |

## Boundaries

- Lists default to the macOS Pi host when signed `op` is available. Select remote Approval Macs explicitly from saved Herdr profiles.
- Pi opens or reuses a normal SSH pseudo-terminal under the desktop login. The saved SSH login can run commands as that user.
- Platform commands check the selected Mac's hardware identity, console login, and signed native `op`.
- Pi can list vault and item metadata or request a previously authorized action by name. An action uses the grant's credential in a fixed HTTPS request and returns status only.
- `/1password status` probes the selection and signed CLI and reports busy state. Action name discovery is a separate operation.
- Optional grants come from `/Library/Application Support/pi-1password/actions.json`. The root-owned protected path must be readable by the SSH desktop login.
- No grant file is needed for lists. An absent file gives an empty action inventory. Grants are never created automatically.
- Old user-owned files passed explicitly with `--actions-file` are not automatically trusted. Grants are Mac-local policy, not Pi-host synced routing configuration.
- The 1Password desktop app verifies the native `op` process and authorizes the terminal. Touch ID can approve a prompt on that Mac. Pi cannot move a system prompt between Macs.

# Upgrade and rollback

1. Record the current registration and Pi launch arguments. Keep the previous installation, configuration and runtime available. Build or install the new version in a separate prefix.
2. Run Omakase's config check from the new prefix under the intended host environment. The check loads the local config, CA and prompts without a reviewer request. Use a disposable setup for a full smoke test.
3. Update the Antigravity command or Pi extension path as shown in the [quickstart](../README.md), then restart the affected host. Preserve unrelated hooks and keep Antigravity's 60-second timeout. Check that the host loaded the expected release.
4. To roll back, restore the recorded paths, configuration and registration together, then restart and confirm the old release loaded.

Use a stable absolute Node path in Antigravity's registration. Removing a version-manager installation can leave the hook command pointing at a missing executable. Antigravity can then run under native permissions alone.

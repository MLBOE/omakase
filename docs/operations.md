# Upgrade and rollback

1. Record the current registration and Pi launch arguments. Keep the previous installation, configuration and runtime available. Build or install the new version in a separate prefix.
2. Run Omakase's config check from the new prefix under the intended host environment. The check loads the local config, CA and prompts without a reviewer request. Use a disposable setup for a full smoke test.
3. Update the Antigravity command or Pi package registration as shown in the [quickstart](../README.md), then restart the affected host. Preserve unrelated hooks and keep Antigravity's 60-second timeout. Check that the host loaded the expected release.
4. To roll back, restore the recorded paths, configuration and registration together, then restart and confirm the old release loaded.

Use a stable absolute Node path in Antigravity's registration. Removing a version-manager installation can leave the hook command pointing at a missing executable. Antigravity can then run under native permissions alone.

## Pi trial and retirement

Use the same Pi executable, home and agent directory as the intended session. Record `pi list`, existing extensions and any explicit `OMAKASE_CONFIG` first. Remove any previous Omakase registration before switching versions. Keep its source for rollback. Run `pi install "$package"` with the absolute installed directory, then `pi list`. Pi can store a relative path in its personal settings. Keep the target directory in place.

Start a fresh ordinary terminal session and a fresh Orca-launched Pi session. In each, verify the expected package loaded once without errors alongside existing extensions, the agent model stayed unchanged, the intended reviewer handled a harmless built-in call, and a refused or cancelled action had no effect. Verify the actual confirmation UI or RPC bridge in that session. A successful launch or package listing alone does not prove review ran. If Orca uses a different agent directory or suppresses extension loading, stop the trial and resolve the launch configuration separately.

To retire the local trial, run `pi remove "$package"`, check `pi list`, restore any prior registration and configuration, then restart affected sessions and verify the previous behavior and other extensions. Retain the prefix while any session or Antigravity hook still uses it.

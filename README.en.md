# dsh-papercuts

A collection of personal-style patches for DSH. Each feature has its own switch and takes effect immediately.

Settings live under **Settings → Plugins → dsh-papercuts**: the top of the page switches between the Interface, Tools and conversation, and Host and system tabs, and related options sit in collapsible groups.

## Interface

**Remember layout widths** — record both widths when you drag the handles; restore them after a reload, a restart, or collapsing and expanding the sidebar.

## Tools and conversation

### PTC waiting limits

Under PTC, the `run_code` budget defaults to 120 s (ceiling 600 s). When it expires, the whole program is aborted — including things like questions and permission escalations that would block indefinitely in other modes.
The plugin therefore removes only the extra PTC deadline and keeps each tool's own timing.
Options:

| Option | Call |
| --- | --- |
| Questions | `ask_user_question` |
| Approvals | `sandbox_permissions` |
| Background jobs | `job_output` |
| Agent waits | `wait_agent` |
| Terminal waits | `terminal_send` |

Detection is textual: the program text must mention the tool name. The cost:

- aliased or dynamically built tool names are missed;
- any match lifts the deadline for the whole program, so a program that mentions these tools loses dead-loop protection;
- programs that never mention them keep their behaviour and the 120 s / 600 s budget.

### Composer keys (off by default)

**Custom Enter keys** — when on, takes over the three Enter combinations in the composer; off keeps DSH native behavior. Defaults: Enter = Send, Ctrl+Enter = New line, Shift+Enter = Steer; each can be set to Send, New line, Steer, or Queue.

- Send: ordinary send; while the agent is busy it follows the DSH busy-Enter preference (Queue by default).
- New line: insert a line break at the caret.
- Steer: steer into the running turn while busy; same as Send when idle.
- Queue: queue for the next turn while busy; same as Send when idle.
- Ctrl and Cmd are treated alike; open trigger menus (/ commands, @ references), IME composition, and Alt or Ctrl+Shift combinations still follow DSH's own logic.
- New lines ride the editor's native line-break path through a synthetic Shift+Enter; Send, Steer, and Queue ride DSH's own submission path through a synthetic Enter. Nothing in DSH itself is modified.

## Host and system

### Windows sandbox permission repair

**Workspace ACL repair** — the windows-acl sandbox writes the directory permissions and the integrity label in one system call, and the label requires `WRITE_OWNER`. When workspace-write preparation fails for a workspace, the plugin grants the signed-in user `(WO)` on that workspace root and retries once.

- At most once per workspace per process.
- The old ACL text is saved under `%DSH_HOME%\dsh-papercuts\acl-backups\` before the change.
- If it cannot repair, the original error is rethrown unchanged.

**Temp directory repair (off by default)** — when `%TEMP%` grants only Modify, the private temp directory inherits the same missing `WRITE_OWNER` (`WO`), which also makes workspace preparation fail.
With this switch on, the plugin grants the temp root an inheritable `(OI)(CI)(WO)` and retries once; it affects the whole temp tree, which is why it stays off.

## Health check

```
GET http://127.0.0.1:<port>/dsh-papercuts/health
{"loaded":true,"features":{"layoutMemory":{"half":"client","enabled":true},"aclRepair":{"armed":true,"enabled":true,"repaired":[]},"tempRepair":{"enabled":false,"repaired":[]},"ptc":{"patched":true,"options":{"ask":true,"approval":true,"jobs":true,"agent":true,"terminal":true}},"keymap":{"half":"client","enabled":false,"enter":"send","ctrlEnter":"newline","shiftEnter":"steer"}}}
```

## Install

> Installing changes `%USERPROFILE%\.dsh`; confirm first. Profiles with HMR recompose after install, so no restart is needed.

Repository: [https://github.com/AkotaP/dsh-papercuts](https://github.com/AkotaP/dsh-papercuts)

**From the Plugins page**: Settings → Plugins → Add plugin, enter `https://github.com/AkotaP/dsh-papercuts`, and confirm `dsh-papercuts` is enabled afterwards.

**From a shell** (non-Desktop profile; the Desktop profile is owned by Electron and rejects the CLI):

```powershell
dsh plugin --profile <name> add https://github.com/AkotaP/dsh-papercuts
```

## Local development

Link the repository directory into the profile: add `"dsh-papercuts": "link:<repository directory>"` to `dependencies` and `dsh-papercuts` to `dsh.profile.bundles`. The package ships its own `cordis.patch.yml` insert row, so do not add it to the profile patch again.

```powershell
$repo = "<repository directory>"
New-Item -ItemType Junction -Path "$env:DSH_PROFILE_DIR\node_modules\dsh-papercuts" -Target $repo
```

After changing the host half (`lib/index.js`), touch the HMR marker comment in the profile patch to force a recompose, then reload the page.

## Tests

```powershell
node --test --test-isolation=none
```

## Compatibility

- Node.js `>=20`, DSH `>=0.2.3-alpha.2` (`engines.dsh` is enforced)
- No runtime dependencies: the host half patches mounted services, the client half uses baseline modules only

## License

MIT, see [LICENSE](LICENSE).

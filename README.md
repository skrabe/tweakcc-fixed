<h1 align="center">tweakcc-fixed</h1>

<p align="center">
  Patch your installed Claude Code: prompts, reminders, UI and hidden features.<br>
  A fork of <a href="https://github.com/Piebald-AI/tweakcc">Piebald's tweakcc</a> that keeps up with current Claude Code.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tweakcc-fixed"><img alt="npm" src="https://img.shields.io/npm/v/tweakcc-fixed?color=cb3837&label=npm&style=flat-square"></a>
  <a href="https://github.com/anthropics/claude-code"><img alt="Supported Claude Code version" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fskrabe%2Ftweakcc-fixed%2Fmain%2Fpackage.json&query=%24.supportedClaudeCode&label=Claude%20Code&color=d97757&style=flat-square"></a>
  <img alt="Platforms: macOS and Linux" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux-4c8bf5?style=flat-square">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="#ready-made-prompts">Ready-made prompts</a> ·
  <a href="#prompt-editing">Prompt editing</a> ·
  <a href="#build-from-source">Build from source</a>
</p>

## Install

```sh
pnpm dlx tweakcc-fixed@latest            # open the settings UI
pnpm dlx tweakcc-fixed@latest --apply    # apply saved settings
pnpm dlx tweakcc-fixed@latest --restore  # restore the original binary
```

Needs Node.js 20+. Restart Claude Code after applying.

> [!IMPORTANT]
> A Claude Code update removes the patches. Run `--apply` again; your settings stay in `~/.tweakcc/`.

## Features

| Feature                                                               | What it does                                                          | Default        |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------- |
| **Prompt overrides**                                                  | Replace any system prompt or tool description with your own Markdown  | Stock          |
| **Dynamic reminders**                                                 | Edit some of the messages Claude Code adds during a session           | Stock          |
| **Rewind fixes**                                                      | Summarize from the selected rewind point, and label rewinds correctly | On             |
| **[fff search](docs/fff-search.md)**                                  | Fuzzy filename discovery and fuzzy `@` completion                     | Off            |
| **Compact at high effort**                                            | Write compaction summaries at high reasoning effort                   | Off            |
| **Output-style reminders**                                            | Give a custom output style its own reminder with `turn-reminder:`     | Off            |
| **Dream mode**                                                        | Unlock `/dream` and auto-dream                                        | Off            |
| **Responsive mode**                                                   | Unlock the bundled plugin; enable it in `/plugin`                     | Off            |
| **Themes and spinners**                                               | Recolor the built-in themes, change thinking verbs and spinner        | Stock          |
| **[Browser bridge](https://github.com/skrabe/claude-browser-bridge)** | Install it from the **Better Claude in Chrome** menu                  | Manual install |

`--list-patches` shows all 61 patches.

<details>
<summary>26 patches don't work on Claude Code 2.1.340 and later yet</summary>

<br>

`toolsets` `input-pattern-highlighters` `input-box-border` `input-chevron-color` `input-cursor-color` `thinker-format` `thinker-symbol-mirror` `shimmer-style` `session-color` `hide-startup-banner` `hide-startup-clawd` `hide-ctrl-g-to-edit` `verbose-property` `token-count-rounding` `statusline-update-throttle` `suppress-rate-limit-options` `suppress-rate-limit-warning` `increase-file-read-limit` `context-limit` `mcp-batch-size` `keybinding-customization` `remember-skill` `auto-accept-plan-mode` `allow-sudo-bypass-permissions` `skip-skill-shell-validation` `everything-glob`

</details>

## Ready-made prompts

**[lobotomized-claude-code](https://github.com/skrabe/lobotomized-claude-code)** is the prompt set I use every day. It cuts Claude Code's prompts down to what the model needs to do the work.

|                          |                                                                           |
| ------------------------ | ------------------------------------------------------------------------- |
| **No security paranoia** | Repeated cautions and security warnings are removed as far as they can go |
| **No nagging**           | Completion reminders and offers to use unrelated features are gone        |
| **Shorter instructions** | Agent, Skill, shell and scheduling prompts are trimmed                    |
| **Nothing breaks**       | Tool arguments and result formats stay documented                         |

**[Install it →](https://github.com/skrabe/lobotomized-claude-code#install)**

## Prompt editing

| Path                                       | Contents                              |
| ------------------------------------------ | ------------------------------------- |
| `~/.tweakcc/config.json`                   | Patch switches and UI settings        |
| `~/.tweakcc/system-prompts/*.md`           | Prompt and tool-description overrides |
| `~/.tweakcc/system-prompts/baselines.json` | The stock text each override replaces |
| `~/.tweakcc/system-reminders/*.md`         | Reminder overrides                    |

```sh
pnpm dlx tweakcc-fixed@latest --validate-system-prompts  # fails if an edit has no effect
pnpm dlx tweakcc-fixed@latest --apply
```

Layer your own overrides on top of a shared set with `--overlay-dir <dir>` or `settings.overlayDirs`.

## Build from source

```sh
git clone https://github.com/skrabe/tweakcc-fixed
cd tweakcc-fixed
pnpm install --frozen-lockfile
pnpm build
node dist/index.mjs --apply
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and test commands.

## License

Forked from [Piebald-AI/tweakcc](https://github.com/Piebald-AI/tweakcc), © Piebald LLC and contributors. [MIT](LICENSE).

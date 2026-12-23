# agy-omp

<p align="center">
  <a href="https://github.com/LinhDangDev/agy-omp/stargazers"><img src="https://img.shields.io/github/stars/LinhDangDev/agy-omp?style=flat-square&logo=github&label=Stars" alt="GitHub stars"></a>
  <a href="https://github.com/LinhDangDev/agy-omp/graphs/contributors"><img src="https://img.shields.io/github/contributors/LinhDangDev/agy-omp?style=flat-square&logo=github&label=Contributors" alt="GitHub contributors"></a>
  <a href="https://github.com/LinhDangDev/agy-omp/network/members"><img src="https://img.shields.io/github/forks/LinhDangDev/agy-omp?style=flat-square&logo=github&label=Forks" alt="GitHub forks"></a>
  <a href="https://github.com/LinhDangDev/agy-omp/issues"><img src="https://img.shields.io/github/issues/LinhDangDev/agy-omp?style=flat-square&logo=github&label=Issues" alt="GitHub issues"></a>
  <img src="https://img.shields.io/github/license/LinhDangDev/agy-omp?style=flat-square&label=License" alt="MIT License">
  <img src="https://img.shields.io/github/last-commit/LinhDangDev/agy-omp?style=flat-square&logo=github&label=Last%20commit" alt="Last commit">
</p>

OMP-style **Tern Surface Protocol (TSP)** UI and transparent **ACP stdio proxy** for **Google Antigravity** (`agy acp --process-per-session`).

Uses Tern's native `omp.editor`, `omp.working`, `omp.welcome`, `omp.user`, `omp.assistant`, `omp.thinking`, `omp.run`, `omp.overlay.permission`, `omp.autocomplete`, and `omp.overlay.hotkeys` TSP roles (matching `tern acp` layout, Fold Work, Fold Thinking, `+A -R` diff review, composer-anchored pickers, OSC 7501/9;4 status, SVG logo blob upload, and native IME editing).

## Prerequisites

- [Bun](https://bun.sh/) on `PATH`
- Google Antigravity CLI (`agy`) on `PATH`
- [Tern](https://stencil.so/tern) terminal

## Installation (Cross-Platform)

```sh
git clone https://github.com/LinhDangDev/agy-omp.git
cd agy-omp
bun link
```

This exposes both `agy-omp` (standalone TSP frontend) and `agy-acp-omp` (transparent ACP stdio proxy) on your `PATH`.

## Two Ways to Use

### 1. Transparent ACP Proxy (`agy-acp-omp`) for Tern's Built-in ACP Chat

Use `agy-acp-omp` as a Custom Agent in Tern (**Settings › Agents › Custom agents**, or `settings.json`):

```json
{
  "agents": {
    "custom": [
      {
        "id": "agy-omp",
        "name": "Antigravity (OMP)",
        "command": "agy-acp-omp",
        "args": []
      }
    ]
  }
}
```

Or invoke directly without linking:

```json
{
  "agents": {
    "custom": [
      {
        "id": "agy-omp",
        "name": "Antigravity (OMP)",
        "command": "bun",
        "args": ["run", "/path/to/agy-omp/src/acp-proxy.ts"]
      }
    ]
  }
}
```

What the proxy adds on top of `agy acp`:
- **Orchestrator config dropdowns** (`Planner`, `Worker / Executor`, and `Presets`) surfaced natively in Tern's ACP UI, synced atomically with `~/.gemini/antigravity-cli/settings.json` with transparent worker reload.
- **Default model & mode auto-sync**: syncs default model with `agy` `settings.json` on `session/new` and remembers your selected execution `defaultMode` (including virtual `YOLO` mode) in `${XDG_CONFIG_HOME:-~/.config}/agy-omp/settings.json` across new/resumed sessions.
- **Virtual YOLO mode**: surfaces `YOLO` in Tern's Mode dropdown and adds `/yolo` (`[on | off | status]`), switching the backing ACP mode to `auto` and auto-approving `session/request_permission` prompts in the proxy.
- **Clean `/` autocomplete**: deduplicates `ck:*` / `ck-*` skills, trims multi-line descriptions to single-line hints, adds `--flag` hints, and merges local skills (`~/.omp/agent/skills`, `.claude/skills`, `.agents/skills`).
- **Zero-token local commands**: `/orch`, `/skills`, `/usage` (live 5h & weekly Antigravity quota table), and `/yolo` execute locally in the proxy.

### 2. Standalone OMP-style TSP UI (`agy-omp`) + Tern Launcher Plugin

Run `agy-omp` directly in any Tern terminal, or install the Luau launcher & session-recovery plugin (`host.luau` + `window.luau`; requires `bun`, `agy`, and `agy-omp` on `PATH`):

```sh
tern plugin install github.com/LinhDangDev/agy-omp/plugin
```

Features & Command Palette (`Ctrl+Shift+P` / `Cmd+K`) commands:
- **New Antigravity (OMP UI) tab**
- **Open Antigravity (OMP UI) beside**
- **Continue latest Antigravity (OMP UI) session**
- **Restore interrupted Antigravity (OMP UI) sessions** (pick one or restore all interrupted sessions after a restart)
- **Toggle Antigravity (OMP UI) auto-resume** (automatically resumes interrupted `agy-omp` panes across Tern daemon or machine restarts, including remote hosts when the plugin is installed on the host daemon)
- **Exit resume hint**: exiting an active `agy-omp` session prints an `agy-omp --resume <sessionId>` command in the terminal scrollback

You can bind any preferred shortcuts to these commands in **Settings › Keyboard**.

## Slash Commands & Shortcuts (`agy-omp`)

| Command / Key | Action |
| --- | --- |
| `/model` or `Alt+P` / `Ctrl+M` | Switch Antigravity model + effort slider (Orchestrator, Gemini 4, Claude) — auto-synced with `agy` `settings.json` |
| `/orchestrator` (`/orch`) or `Alt+O` | Configure Orchestrator **Planner** & **Worker (Executor)** models + presets + live ACP worker reload |
| `/skills` (`/skill`) or `Alt+S` / `Ctrl+K` | Full searchable modal browser for all skills (Recent, Project, ClaudeKit `ck:*`, OMP, Antigravity plugins) |
| `/skill:<name>` or `/<skill>` | Invoke skills at start or inline mid-prompt (auto-deduplicates `ck:*`/`ck-*`, resolves local/OMP `SKILL.md`) |
| `--<flag>` after slash command | OMP-style flag autocomplete for skills (e.g. `/ck:cook --tdd --fast`, `/ck:plan --hard --html`) |
| `/mode` or `Alt+M` | Switch/cycle execution mode (`Default`, `Accept edits`, `Auto`, `Plan`, `YOLO`) — remembered across sessions in `${XDG_CONFIG_HOME:-~/.config}/agy-omp/settings.json` |
| `/yolo` | Toggle virtual **YOLO** mode (`on` / `off` / `status`) — auto-approves all tool permissions |
| `/effort` or `Shift+Tab` / `Alt+T` | Cycle or pick thinking / reasoning effort level (`Low`, `Medium`, `High`, `Extra`) |
| `/usage` (`/quota`) or `Alt+U` | Fetch on demand and show 5-hour & weekly Google Antigravity account quota usage (also shown in composer bar once fetched) |
| `/sessions` (`/resume`) / `/fork` | Browse & resume previous sessions (with folder scope toggle), or fork current conversation |
| `/new` / `/copy` / `/clear` | Start a new session / Copy last answer (OSC 52) / Clear visible transcript |
| `/config` (`/settings`) | Open unified settings & ACP config picker (`Ctrl+O` toggles all tool outputs, `Ctrl+T` toggles to-do) |
| `/help` or `?` (empty prompt) | Show commands, skills & shortcuts modal (`Esc` twice clears draft, `Alt+Up` edits queued prompt) |
| `/`, `--`, or `@` in composer | Caret-anchored inline autocomplete (`Tab` accepts ghost completion without sending, `/skill:` opens skills inline) |
| `Ctrl+V` / `Alt+V` (or drag-drop) | Paste clipboard images, copied/dropped image files (PNG/JPEG/GIF/WebP/BMP), or auto-collapse large pastes (`Ctrl+Shift+V` pastes raw text) |
| `Enter` / `Ctrl+Enter` / `Esc` | Send prompt / Queue prompt after turn (`Ctrl+Q`) / Close overlay, cancel turn, or deny permission |

## Development & Tests

```sh
cd agy-omp
bun test
```

## Contributors

Thanks to everyone who has contributed to agy-omp!

<a href="https://github.com/LinhDangDev/agy-omp/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=LinhDangDev/agy-omp" alt="agy-omp contributors" />
</a>

Made with [contrib.rocks](https://contrib.rocks).

## Star History

<a href="https://star-history.com/#LinhDangDev/agy-omp&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=linhdangdev/agy-omp&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=linhdangdev/agy-omp&type=Date" />
    <img alt="Star history chart for agy-omp" src="https://api.star-history.com/svg?repos=linhdangdev/agy-omp&type=Date" />
  </picture>
</a>

## License

[MIT](LICENSE)

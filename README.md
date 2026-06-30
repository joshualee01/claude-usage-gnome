# Claude Usage — GNOME Shell Extension

Shows your **Claude Code usage** (5-hour session / weekly limits) in the top panel,
right next to the clock. Click the indicator for a per-model breakdown and reset times.

The data is exactly what `claude /usage` shows — utilization **percent used** for the
5-hour session window and the 7-day window (plus per-model Opus/Sonnet when available).

```
⟠ 31% · 1%        ← 5-hour used · weekly used
```

## How it works

- **Simple periodic polling.** Fetches usage once every `POLL_SECONDS` (default 5 min) and
  shows it. Real-time isn't needed and 5-minute spacing keeps the call rate light
  (~12 requests/hour), so it never trips the endpoint's rate limit.
- **Always visible, stable.** The indicator stays in the panel; once a value is fetched it
  stays put. Transient failures (rate-limit blips, network) are ignored and the last good
  number is kept — no flickering between a percentage and an error glyph. Only a persistent
  auth failure (expired token) shows a red `⚠`.
- The panel label only repaints when the displayed value actually changes (1% granularity).

## Data source & auth

- Endpoint: `GET https://api.anthropic.com/api/oauth/usage`
- Auth: the OAuth access token from `~/.claude/.credentials.json`
  (`claudeAiOauth.accessToken`), which Claude Code refreshes automatically.
- The token is passed to `curl` via stdin (`-K -`), **never** on the command line,
  so it does not leak through `ps`/`/proc`.

> ⚠️ **Unofficial.** `api.anthropic.com/api/oauth/usage` is the same endpoint the
> Claude Code `/usage` command calls, but it is not a documented/supported public API.
> Anthropic may change or remove it at any time. This extension is unaffiliated with
> Anthropic and provided as-is.

## Requirements

- GNOME Shell 45–48 (ESM-only era). Tested on GNOME Shell 46 / X11 / Ubuntu 24.04.
- [Claude Code](https://claude.com/claude-code) installed and logged in (so the token in
  `~/.claude/.credentials.json` stays fresh).
- `curl` available on `PATH`.

## Install

```bash
git clone https://github.com/<you>/claude-usage-gnome.git
cp -r claude-usage-gnome ~/.local/share/gnome-shell/extensions/claude-usage@gwang.local
# X11: reload the shell with Alt+F2 → r → Enter   (Wayland: log out and back in)
gnome-extensions enable claude-usage@gwang.local
```

If nothing appears, make sure user extensions are enabled globally:

```bash
gsettings set org.gnome.shell disable-user-extensions false
```

> The destination folder name **must** match the `uuid` in `metadata.json`
> (`claude-usage@gwang.local`). Rename both together if you want a different id.

## Notes

- Editing `extension.js` requires a **full shell reload** (X11: `Alt+F2 → r`) to take
  effect — `disable`/`enable` reuses the cached module and won't pick up new code.
- The indicator hiding after idle is by design (battery-style), not a bug.

## License

MIT — see [LICENSE](LICENSE).

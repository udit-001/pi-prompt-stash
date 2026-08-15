# pi-prompt-stash

Stash editor text in [pi](https://github.com/earendil-works/pi-coding-agent) with one keystroke -- free the editor without losing a word, then browse, restore, or delete it later.

## Install

```bash
pi install git:github.com/udit-001/pi-prompt-stash
```

## Use

- `Alt+S` — stash current editor text (clears the editor)
- `/stashed-prompts` — browse stashes: filter, view, restore (keep or delete), delete

Stashes survive pi restarts and new sessions. They are scoped per project (git repo root), stored under `~/.pi/agent/prompt-stash/`. Manual delete only.

## License

MIT

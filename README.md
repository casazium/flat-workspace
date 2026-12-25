# Decklepad

A block-based team workspace with flat per-workspace pricing, open formats in and out, and AI at cost. The repository keeps its working name, flat-workspace ([decision 0091](docs/decisions/0091-product-name.md)).

- Plan: [docs/research/proposal-v3.md](docs/research/proposal-v3.md)
- Rules for contributors and Claude Code: [CLAUDE.md](CLAUDE.md)
- Open work: [docs/tasks.md](docs/tasks.md)
- How the parts fit together: [docs/architecture.md](docs/architecture.md)

## Setup

Requires Node 24 or later.

```bash
corepack enable
pnpm install
pnpm clean-room && pnpm license-audit && pnpm test-policy && pnpm typecheck && pnpm test
```

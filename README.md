# Decklepad

A block-based team workspace with flat per-workspace pricing, open formats in and out, and AI at cost. The repository keeps its working name, flat-workspace ([decision 0091](docs/decisions/0091-product-name.md)).

- Plan: [docs/research/proposal-v3.md](docs/research/proposal-v3.md)
- Rules for working on the code: [CLAUDE.md](CLAUDE.md)
- Open work: [docs/tasks.md](docs/tasks.md)
- How the parts fit together: [docs/architecture.md](docs/architecture.md)

## Setup

For people working on Decklepad, or with written permission to run it ([License](#license)). Requires Node 24 or later.

```bash
corepack enable
pnpm install
pnpm clean-room && pnpm license-audit && pnpm test-policy && pnpm typecheck && pnpm test
```

## License

Copyright © 2026 Bob Casazza, doing business as Casazium. All rights reserved.

The code is public to read, but it isn't open source. You may read it and review its security; anything else needs written permission. See [LICENSE](LICENSE). We don't take code from outside; [CONTRIBUTING.md](CONTRIBUTING.md) says how to report a problem or send an idea.

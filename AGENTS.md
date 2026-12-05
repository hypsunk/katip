# KATIP (`@hypsunk/katip` 0.9.5)

TypeScript/ESM (NodeNext, Node >=22.22) CLI wrapping Pi. Do not edit `dist/` directly; run `npm run build` to compile `src/` into `dist/`.

## Versioning (Stable SemVer, no `-devNNN`)
- Small/incremental changes: bump patch (`0.8.0` → `0.8.1`); after `x.x.9`, roll over to the next minor/major (`0.8.9` → `0.9.0`, `0.9.9` → `1.0.0`).
- Extensive/major changes: bump directly to the next minor or major (`0.9.0`, `1.0.0`).
- Sync version across `package.json`, `package-lock.json`, `AGENTS.md`, `README.md`, `README.en.md`, `RELEASES.md`, and `assets/*.svg`.

## Commands
- `npm run build`
- `npm run typecheck`
- `npm run architecture:check`
- `npm test`
- `node scripts/check-pi-rpc.mjs`

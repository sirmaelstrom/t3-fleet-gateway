# AGENTS.md

`t3-fleet-gateway` runs erasable TypeScript directly on Node 24.22.1+ or 26.12.1+ (no build step).

## Commands

```sh
npm install                              # install dependencies
npm run typecheck                        # tsc --noEmit
npm test                                 # node scripts/test-run.ts (checks t3fg-* temp cleanup)
node scripts/test-run.ts test/<file>.ts  # single test file
npm run privacy:check                    # required before commits/PRs (public repo)
npm run check                            # typecheck + test + privacy:check
```

## Notes

- Public repository: use synthetic placeholders only (`main`, `example-org/example-repo`, `https://gateway.example.ts.net`, RFC 5737 IPs) and run `npm run privacy:check`.
- MCP tools live in `src/mcp/` and register in `src/gateway.ts`; executable invariants live in `test/invariants.test.ts` and MCP output schema stability is pinned by `test/tool-schemas.test.ts`.

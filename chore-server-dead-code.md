## Why the change

Two server leftovers have had no caller since the proxy and desktop server moved to Effect, so deleting them keeps the migration's remaining work honest.

## Special things to note

- Deletions only. `tests/response-stream.test.ts` held only `readCompletedResponse` cases, so the file goes; `completedResponse` stays and is still covered through the proxy and connections.
- Baselines are untouched; the bookkeeping PR records the lower counts.

## Change outline

```diff
- apps/server/src/json-file.ts              (no importer since #414; platform/json-file.ts is the live one)
- apps/server/package.json                  "./json-file" export
- tests/domain-boundaries.test.ts           'json-file.ts' root-file entry
- apps/server/src/models/response-stream.ts readCompletedResponse + its `allow=effectRuns` header
- apps/server/tests/response-stream.test.ts
~ docs/effect-migration.md                  both items marked done
```

<details>
<summary>Verification</summary>

- `git grep` showed no other importer of either.
- `pnpm build`, `pnpm typecheck`, `pnpm typecheck:root` pass locally.
- `turbo run test --filter=@wisp/server --filter=@wisp/tests` pass locally.

</details>

🤖 Generated with [Claude Code](https://claude.com/claude-code)

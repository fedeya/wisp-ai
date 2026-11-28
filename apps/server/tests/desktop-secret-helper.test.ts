import { it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, Layer, Redacted } from 'effect';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as SecretVault from '../src/platform/secret-vault.ts';
// Compile the desktop helper first; the test skips without it.
const desktopHelper =
  process.env.WISP_TEST_DESKTOP_EXE ||
  fileURLToPath(new URL('../../desktop/src-tauri/target/release/wisp.exe', import.meta.url));
it.effect.skipIf(process.platform !== 'win32' || !existsSync(desktopHelper))(
  'compiled Windows secret helper round-trips UTF-8 with per-user encryption',
  () =>
    Effect.gen(function* () {
      const vault = yield* SecretVault.SecretVault;
      const key = 'test-' + randomUUID();
      const roundTrip = Effect.fnUntraced(function* (value: string, message: string) {
        yield* vault.write(key, Redacted.make(value));
        assert.equal(Redacted.value(yield* vault.read(key)), value, message);
      });
      yield* Effect.gen(function* () {
        yield* roundTrip('private-é-测试-value', 'the value must round-trip as UTF-8');
        yield* roundTrip('é-测试-'.repeat(10000), 'stdout must be fully drained before resolving');
      }).pipe(Effect.ensuring(Effect.orDie(vault.write(key, Redacted.make('')))));
    }).pipe(
      Effect.provide(
        SecretVault.layerHelper({ command: [desktopHelper] }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

import { onTestFinished, vi } from 'vitest';
import { Effect, Schema } from 'effect';
import { TestConsole } from 'effect/testing';

/** One line of `serverLogging`'s output: a JSON object. */
const LogLine = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeLogLine = Schema.decodeUnknownEffect(LogLine);
const decodeLogLineSync = Schema.decodeUnknownSync(LogLine);

/**
 * Captures what the server logs to `console.log` until the test finishes.
 * Each call returns the JSON lines logged so far, the ones of `event` when it
 * is given; a line that is not a JSON object throws.
 */
export function captureLogs() {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => output.mockRestore());
  return (event?: string) =>
    output.mock.calls
      .map(([line]: unknown[]) => decodeLogLineSync(line))
      .filter((log) => event === undefined || log.event === event);
}

/**
 * The JSON lines `serverLogging` wrote to an Effect test's `TestConsole`, the
 * ones of `event` when it is given. A line that is not a JSON object fails the test.
 */
export const testLogs = (event?: string) =>
  TestConsole.logLines.pipe(
    Effect.flatMap(Effect.forEach((line) => decodeLogLine(line))),
    Effect.map((logs) => logs.filter((log) => event === undefined || log.event === event)),
    Effect.orDie,
  );

import { onTestFinished, vi } from 'vitest';
import { Effect, Schema } from 'effect';
import { TestConsole } from 'effect/testing';
import { z } from 'zod';

const logRecord = z.looseObject({});

export function captureLogs() {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => output.mockRestore());
  return (event?: string) =>
    output.mock.calls
      .map(([line]: unknown[]) => {
        if (typeof line !== 'string') throw new Error('Expected a JSON log line');
        return logRecord.parse(JSON.parse(line));
      })
      .filter((log) => event === undefined || log.event === event);
}

const decodeLogLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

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

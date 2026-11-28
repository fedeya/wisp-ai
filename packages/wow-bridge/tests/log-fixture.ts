import { Logger, References, Schema } from 'effect';

/** The structured fields of a log line; the transport and the requests only log JSON values. */
const LogFields = Schema.Record(Schema.String, Schema.Json);

export function captureLogs() {
  const entries: { name: string; fields: typeof LogFields.Type }[] = [];
  const layer = Logger.layer([
    Logger.make(({ fiber }) => {
      const { event: name, ...fields } = fiber.getRef(References.CurrentLogAnnotations);
      if (typeof name === 'string') {
        entries.push({ name, fields: Schema.decodeUnknownSync(LogFields)(fields) });
      }
    }),
  ]);
  return {
    layer,
    entries: (event: string) =>
      entries.filter(({ name }) => name.startsWith(event)).map(({ fields }) => fields),
  };
}

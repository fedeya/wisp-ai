// @effect-migrated
import type { createOpenAI } from '@ai-sdk/openai';
import { Option, Schema } from 'effect';
type CallOptions = Parameters<
  ReturnType<ReturnType<typeof createOpenAI>['responses']>['doStream']
>[0];

export function subscriptionCallOptions(options: CallOptions): CallOptions {
  const openai = { ...options.providerOptions?.openai };
  // The SDK must know this before it serializes reasoning/tool history. Setting
  // it only in the HTTP proxy makes the next turn reference unpersisted items.
  openai.store = false;
  // The AI SDK adds this for API-key providers. ChatGPT subscription grants reject it.
  delete openai.safetyIdentifier;
  return { ...options, providerOptions: { ...options.providerOptions, openai } };
}

/** JSON Schema keywords whose value is a schema, a list of schemas, or schemas by name. */
const SUBSCHEMA = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'contentSchema',
]);
const SUBSCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SUBSCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]);

const JsonObject = Schema.Record(Schema.String, Schema.Json);
const isJsonObject = Schema.is(JsonObject);
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const isJsonArray = Schema.is(Schema.Array(Schema.Json));

/**
 * A JSON Schema without the `propertyNames` keyword, at any depth. Values
 * that are not schemas, such as `default`, and properties named
 * `propertyNames` are kept.
 */
function schemaWithoutPropertyNames(schema: Schema.Json): Schema.Json {
  if (!isJsonObject(schema)) {
    return schema;
  }
  return Object.fromEntries(
    Object.entries(schema).flatMap(([keyword, value]): [string, Schema.Json][] => {
      if (keyword === 'propertyNames') return [];
      if (SUBSCHEMA_MAPS.has(keyword)) return [[keyword, eachByName(value)]];
      if (SUBSCHEMA_LISTS.has(keyword) || (keyword === 'items' && isJsonArray(value))) {
        return [[keyword, eachInList(value)]];
      }
      if (SUBSCHEMA.has(keyword)) return [[keyword, schemaWithoutPropertyNames(value)]];
      return [[keyword, value]];
    }),
  );
}

/** Each schema of a list, without `propertyNames`. */
const eachInList = (schemas: Schema.Json) =>
  isJsonArray(schemas) ? schemas.map(schemaWithoutPropertyNames) : schemas;

/** Each schema of a map by name, without `propertyNames`. */
const eachByName = (schemas: Schema.Json) =>
  isJsonObject(schemas)
    ? Object.fromEntries(
        Object.entries(schemas).map(([name, schema]) => [name, schemaWithoutPropertyNames(schema)]),
      )
    : schemas;

/**
 * OpenAI's tool schemas do not support `propertyNames`, which a record's key
 * rules become. The AI SDK removes it before sending, and warns on every
 * request that does; Wisp removes it first. The keys are still checked when a
 * call's input is decoded.
 */
export function withoutPropertyNames(options: CallOptions): CallOptions {
  return {
    ...options,
    tools: options.tools?.map((tool) =>
      tool.type === 'function'
        ? Option.match(decodeJsonObject(tool.inputSchema), {
            onNone: () => tool,
            onSome: (schema) => ({ ...tool, inputSchema: schemaWithoutPropertyNames(schema) }),
          })
        : tool,
    ),
  };
}

export function filterWebSearch(options: CallOptions, enabled: boolean): CallOptions {
  if (enabled) {
    return options;
  }
  const blocked = (options.tools || []).filter(
    (tool) =>
      tool.name === 'web_search' ||
      tool.name === 'web__web_search' ||
      tool.name === 'wowhead__web_search' ||
      (tool.type !== 'function' && tool.id.startsWith('openai.web_search')),
  );
  const names = new Set(blocked.map((tool) => tool.name));
  // Filtering preserves the input model's tool version (v2/v3/v4).
  const toolChoice: CallOptions['toolChoice'] =
    options.toolChoice?.type === 'tool' && names.has(options.toolChoice.toolName)
      ? { type: 'auto' }
      : options.toolChoice;
  return {
    ...options,
    tools: options.tools?.filter((tool) => !names.has(tool.name)),
    toolChoice,
  };
}

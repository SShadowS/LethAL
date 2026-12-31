/** AL's built-in type names in the spelling this repository compares against. Object types (`Record X`) are not here. */
const BUILT_IN_TYPES: ReadonlyMap<string, string> = new Map(
  [
    "BigInteger",
    "BigText",
    "Boolean",
    "Byte",
    "Char",
    "Code",
    "Date",
    "DateFormula",
    "DateTime",
    "Decimal",
    "Duration",
    "Guid",
    "InStream",
    "Integer",
    "JsonArray",
    "JsonObject",
    "JsonToken",
    "JsonValue",
    "Label",
    "Option",
    "OutStream",
    "RecordId",
    "RecordRef",
    "FieldRef",
    "KeyRef",
    "Text",
    "Time",
    "Variant",
  ].map((t) => [t.toLowerCase(), t] as const),
);

/**
 * R1532: `integer` -> `Integer`, `CODE[20]` -> `Code[20]`. AL ignores letter case, and the operators compare type
 * texts. Only when the WHOLE text is one built-in name with an optional `[n]`: a `Record "x"` or any other object
 * name stays as written.
 */
export function canonicalTypeText(text: string): string {
  const m = /^([A-Za-z]+)(\s*\[[^\]]*\])?$/.exec(text);
  const name = BUILT_IN_TYPES.get(m?.[1]?.toLowerCase() ?? "");
  return name === undefined ? text : `${name}${m?.[2] ?? ""}`;
}

import { describe, expect, it } from "bun:test";
import { normalizeSchemaForFactoryDroid } from "../src/transport/schema-allowlist";

type Schema = Record<string, unknown>;
type Case = [label: string, input: unknown, expected: unknown];

/** One `toEqual` row per case: `fn(input)` must equal `expected`. */
function equalCases(fn: (schema: never) => unknown, cases: Case[]): void {
	it.each(cases)("%s", (_label, input, expected) => {
		expect(fn(input as never)).toEqual(expected);
	});
}

const stringList = { type: "array", items: { type: "string" } };

describe("normalizeSchemaForFactoryDroid", () => {
	const stringOrList = [{ type: "string" }, stringList];
	const stringOrNumber = [{ type: "string" }, { type: "number" }];

	equalCases(normalizeSchemaForFactoryDroid, [
		[
			"keeps a union of different types as anyOf instead of a string with items",
			{ type: "object", properties: { model: { anyOf: [...stringOrList, { type: "null" }] } } },
			{ type: "object", properties: { model: { anyOf: stringOrList, nullable: true } } },
		],
		// anyOf never rides beside the node's own type or properties, and branches of different types never merge.
		[
			"drops anyOf beside own properties",
			{ type: "object", properties: { a: { type: "string" } }, anyOf: [{ type: "string" }, { type: "integer" }] },
			{ type: "object", properties: { a: { type: "string" } } },
		],
		["drops anyOf beside own type", { type: "string", anyOf: stringOrList }, { type: "string", nullable: false }],
		[
			"narrows to one branch type beside a keyword",
			{ format: "x", anyOf: stringOrList },
			{ format: "x", type: "string", nullable: false },
		],
		[
			"drops required names that narrowing a mixed union leaves undefined",
			{
				type: "object",
				properties: { x: { type: "string" } },
				anyOf: [{ type: "string" }, { type: "object", required: ["a"] }],
			},
			{ type: "object", properties: { x: { type: "string" } }, nullable: false },
		],
		[
			"keeps the stricter bound when allOf and a union both set it",
			{
				anyOf: [
					{ type: "number", minimum: 5 },
					{ type: "number", minimum: 10 },
				],
				allOf: [{ type: "number", minimum: 0 }],
			},
			{ type: "number", minimum: 5, nullable: false },
		],
		// allOf fields count when deciding whether anyOf can stay.
		[
			"narrows anyOf by a sibling allOf type",
			{ anyOf: stringOrNumber, allOf: [{ type: "string" }] },
			{ type: "string", nullable: false },
		],
		[
			"narrows a nested allOf union",
			{ allOf: [{ anyOf: stringOrNumber }, { type: "string" }] },
			{ type: "string", nullable: false },
		],
		[
			"narrows a union property merged across allOf",
			{
				allOf: [
					{ type: "object", properties: { x: { anyOf: stringOrNumber } } },
					{ type: "object", properties: { x: { type: "string" } } },
				],
			},
			{ type: "object", properties: { x: { type: "string", nullable: false } } },
		],
		[
			"intersects two mixed unions joined by allOf",
			{ allOf: [{ anyOf: stringOrNumber }, { anyOf: [{ type: "string", pattern: "^x$" }, { type: "boolean" }] }] },
			{ type: "string", pattern: "^x$", nullable: false },
		],
		[
			"keeps both surviving pairings of intersected unions",
			{ allOf: [{ anyOf: stringOrNumber }, { anyOf: [{ type: "string" }, { type: "number", minimum: 3 }] }] },
			{ anyOf: [{ type: "string" }, { type: "number", minimum: 3 }] },
		],
		// Enum conjunction admits only values both sides allow.
		[
			"intersects enums",
			{
				allOf: [
					{ anyOf: [{ type: "string", enum: ["a", "b"] }, { type: "number" }] },
					{ anyOf: [{ type: "string", enum: ["b", "c"] }, { type: "boolean" }] },
				],
			},
			{ type: "string", enum: ["b"], nullable: false },
		],
		// A typed branch of another type lends no `items` to a string through an untyped sibling.
		[
			"narrows untyped branches",
			{ anyOf: [{}, stringList], allOf: [{ type: "string" }] },
			{ type: "string", nullable: false },
		],
		// The union's pattern is narrower than a match-all an allOf merged in first.
		[
			"keeps the union pattern",
			{ anyOf: [{ type: "string", pattern: "^a$" }], allOf: [{ type: "string", pattern: ".*" }] },
			{ type: "string", pattern: "^a$", nullable: false },
		],
		[
			"drops required names a mixed-union branch does not define",
			{ anyOf: [{ type: "object", required: ["a"] }, { type: "string" }] },
			{ anyOf: [{ type: "object" }, { type: "string" }] },
		],
		[
			"drops inherited-name required entries",
			{
				anyOf: [
					{ type: "object", properties: { a: { type: "string" } }, required: ["constructor"] },
					{ type: "string" },
				],
			},
			{ anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "string" }] },
		],
		[
			"merges an untyped branch into its typed sibling",
			{ type: "object", properties: { value: { anyOf: [{ type: "string" }, {}] } } },
			{ type: "object", properties: { value: { type: "string", nullable: false } } },
		],
	]);

	it("narrows collapsed object branches inside allOf", () => {
		const normalized = normalizeSchemaForFactoryDroid({
			allOf: [
				{
					anyOf: [
						{ type: "object", properties: { y: { anyOf: stringOrNumber } } },
						{ type: "object", properties: { y: { type: "string" } } },
						{ type: "string" },
					],
				},
				{ type: "object" },
			],
		}) as { properties: Schema };
		expect(normalized.properties.y).toEqual({ type: "string", nullable: false });
	});

	it.each([
		// Parent required survives an anyOf collapse; union-only fields are not required.
		[
			"anyOf",
			[
				{ properties: { x: { type: "string" } }, required: ["x"] },
				{ properties: { y: { type: "number" } }, required: ["y"] },
			],
			["mode", "x", "y"],
			["mode"],
		],
		// A union field is required only when every branch requires it.
		[
			"oneOf",
			[
				{ properties: { id: { type: "string" }, x: { type: "string" } }, required: ["id", "x"] },
				{ properties: { id: { type: "string" }, y: { type: "number" } }, required: ["y", "id"] },
			],
			["id", "mode", "x", "y"],
			["mode", "id"],
		],
		// allOf still unions required.
		[
			"allOf",
			[
				{ properties: { x: { type: "string" } }, required: ["x"] },
				{ properties: { y: { type: "number" } }, required: ["y"] },
			],
			["mode", "x", "y"],
			["mode", "x", "y"],
		],
	])("merges %s object branches into parent properties and required", (combinator, branches, keys, required) => {
		const normalized = normalizeSchemaForFactoryDroid({
			type: "object",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			[combinator]: branches,
		}) as { properties: Schema; required: string[] };
		expect(Object.keys(normalized.properties).sort()).toEqual(keys);
		expect(normalized.required).toEqual(required);
	});
});

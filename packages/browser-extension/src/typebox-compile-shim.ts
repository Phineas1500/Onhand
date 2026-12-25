import { Value } from "typebox/value";

export function Compile(schema: any) {
	return {
		Check: (value: unknown) => Value.Check(schema, value),
		Errors: (value: unknown) => Value.Errors(schema, value),
	};
}

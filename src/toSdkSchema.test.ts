import type { JsonSchema } from "xsschema";

import { expect, test } from "vitest";

import { toSdkSchema } from "./toSdkSchema.js";

type Advertised = {
  "~standard": { jsonSchema: { output: (options: object) => unknown } };
};

// Zod before 4.2 carries no JSON Schema of its own, so its schema reaches the
// converter, which hands it to Zod's `toJSONSchema`: from before 4.4, that
// copies the id of `.meta({ id })` in as well.
test("advertises a converted Zod schema without the id it copies in", async () => {
  const address = {
    additionalProperties: false,
    properties: { city: { type: "string" } },
    required: ["city"],
    type: "object",
  };
  // As Zod 4.1 writes `z.object({ shipTo: address })`.
  const order = {
    $schema: "http://json-schema.org/draft-07/schema#",
    additionalProperties: false,
    properties: { shipTo: { $ref: "#/definitions/Address" } },
    required: ["shipTo"],
    type: "object",
  };
  const zod41 = {
    "~standard": {
      validate: (value: unknown) => ({ value }),
      vendor: "zod",
      version: 1,
    },
  };

  const advertised = (await toSdkSchema(
    zod41,
    "output",
    async () =>
      ({
        ...order,
        definitions: { Address: { id: "Address", ...address } },
      }) as JsonSchema,
  )) as Advertised;

  expect(
    advertised["~standard"].jsonSchema.output({ target: "draft-2020-12" }),
  ).toEqual({ ...order, definitions: { Address: address } });
});

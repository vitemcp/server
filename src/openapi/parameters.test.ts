import { describe, expect, it } from "vitest";

import type { QueryPair } from "./parameters.js";
import type { OpenApiParameter } from "./types.js";

import {
  appendQueryParameter,
  serializePathParameter,
  serializeSimpleParameter,
  toQueryString,
} from "./parameters.js";

const parameter = (overrides: Partial<OpenApiParameter>): OpenApiParameter => ({
  in: "query",
  name: "tags",
  ...overrides,
});

/** The query a parameter adds, as it goes on the wire. */
const encodedQueryString = (
  overrides: Partial<OpenApiParameter>,
  value: unknown,
): string => {
  const query: QueryPair[] = [];
  appendQueryParameter(query, parameter(overrides), value);
  return toQueryString(query);
};

const queryString = (
  overrides: Partial<OpenApiParameter>,
  value: unknown,
): string => decodeURIComponent(encodedQueryString(overrides, value));

describe("query parameters", () => {
  it("repeats the key for an array under the default form/explode style", () => {
    expect(queryString({}, ["a", "b"])).toBe("tags=a&tags=b");
  });

  it("joins an array with a comma when explode is off", () => {
    expect(queryString({ explode: false }, ["a", "b"])).toBe("tags=a,b");
  });

  // Encoded with the comma inside an item, the separator could not be told
  // from it: `x%2Cy%2Cz` (fastmcp#691).
  it.each<[string, unknown, string]>([
    ["an array", ["x,y", "z"], "tags=x%2Cy,z"],
    ["an object's key", { "a,b": "c" }, "tags=a%2Cb,c"],
    ["an object's value", { a: "b,c" }, "tags=a,b%2Cc"],
    ["a JSON item", [{ id: [1, 2] }], "tags=%7B%22id%22%3A%5B1%2C2%5D%7D"],
  ])(
    "leaves the commas between the items of %s unexploded, not those inside one",
    (_label, value, expected) => {
      expect(encodedQueryString({ explode: false }, value)).toBe(expected);
    },
  );

  it("encodes a space or pipe between items as one inside an item", () => {
    expect(encodedQueryString({ style: "spaceDelimited" }, ["a b", "c"])).toBe(
      "tags=a%20b%20c",
    );
    expect(encodedQueryString({ style: "pipeDelimited" }, ["a|b", "c"])).toBe(
      "tags=a%7Cb%7Cc",
    );
  });

  it("encodes the name and every other value whole", () => {
    expect(encodedQueryString({ name: "a b[c]" }, ["x,y", "1+1"])).toBe(
      "a%20b%5Bc%5D=x%2Cy&a%20b%5Bc%5D=1%2B1",
    );
  });

  it("uses the delimiter the style names", () => {
    expect(queryString({ style: "spaceDelimited" }, ["a", "b"])).toBe(
      "tags=a b",
    );
    expect(queryString({ style: "pipeDelimited" }, ["a", "b"])).toBe(
      "tags=a|b",
    );
  });

  it("spreads an exploded object across its own keys", () => {
    expect(queryString({ name: "filter" }, { colour: "red", size: 2 })).toBe(
      "colour=red&size=2",
    );
  });

  // Each member is a field of its own, so a value nested in one is sent as a
  // form body's field is. As JSON, `range={"gte":2}` reached a server as one
  // string, and `tags=["a","b"]` as one tag.
  it.each([{}, { explode: true }, { style: "form" }])(
    "expands a value nested in an exploded object as a form field, with %o",
    (overrides) => {
      expect(
        queryString(
          { ...overrides, name: "filter" },
          {
            empty: [],
            range: { gte: 2, lte: null },
            status: "open",
            tags: ["a", null, "b"],
          },
        ),
      ).toBe("range[gte]=2&status=open&tags=a&tags=b");
    },
  );

  it("indexes an array of objects nested in an exploded object", () => {
    expect(
      queryString(
        { name: "filter" },
        { items: [{ price: "p1" }, { price: "p2", quantity: 2 }] },
      ),
    ).toBe("items[0][price]=p1&items[1][price]=p2&items[1][quantity]=2");
  });

  it.each<[Partial<OpenApiParameter>, string]>([
    [{ explode: false }, 'filter=range,{"gte":2}'],
    [{ style: "pipeDelimited" }, 'filter=range|{"gte":2}'],
    [{ style: "spaceDelimited" }, 'filter=range {"gte":2}'],
  ])(
    "still sends a value nested in an object joined into one as JSON, with %o",
    (overrides, expected) => {
      expect(
        queryString({ ...overrides, name: "filter" }, { range: { gte: 2 } }),
      ).toBe(expected);
    },
  );

  it("flattens an unexploded object into alternating key and value", () => {
    expect(
      queryString({ explode: false, name: "filter" }, { colour: "red" }),
    ).toBe("filter=colour,red");
  });

  it("brackets each property under deepObject", () => {
    expect(
      queryString({ name: "filter", style: "deepObject" }, { colour: "red" }),
    ).toBe("filter[colour]=red");
  });

  // As JSON, `filter[range]={"gte":2}`, a server read it as one string.
  it("brackets a value nested in a deepObject at every level", () => {
    expect(
      queryString(
        { name: "filter", style: "deepObject" },
        { empty: [], range: { gte: 2, lte: null }, tags: ["a", null, "b"] },
      ),
    ).toBe("filter[range][gte]=2&filter[tags]=a&filter[tags]=b");
  });

  // Each was left out of the request without a word. Stripe declares its
  // `expand` lists as deepObject arrays, and reads them under `expand[]`:
  // repeated bare, `expand=customer&expand=invoice`, a server that tells a
  // list by its brackets read the last item alone (fastmcp#752).
  it.each<[unknown, string]>([
    [["customer", "invoice"], "expand[]=customer&expand[]=invoice"],
    [["customer", null, 2], "expand[]=customer&expand[]=2"],
    [
      [{ price: "p1" }, { price: "p2" }],
      "expand[0][price]=p1&expand[1][price]=p2",
    ],
    ["customer", "expand=customer"],
  ])(
    "sends a deepObject parameter given %j rather than leaving it out",
    (value, expected) => {
      expect(queryString({ name: "expand", style: "deepObject" }, value)).toBe(
        expected,
      );
    },
  );

  it("skips a parameter with no value", () => {
    expect(queryString({}, undefined)).toBe("");
    expect(queryString({}, null)).toBe("");
  });

  it.each([
    { explode: true, style: "form" },
    { explode: false, style: "form" },
    { explode: false, style: "spaceDelimited" },
    { explode: false, style: "pipeDelimited" },
  ])(
    "skips an empty array or object with style=$style, explode=$explode",
    (overrides) => {
      // Not `tags=`, which an API would read as a filter for the empty string.
      expect(queryString(overrides, [])).toBe("");
      expect(queryString(overrides, {})).toBe("");
      expect(queryString(overrides, { colour: undefined })).toBe("");
    },
  );

  it("still sends an empty string, which is a value", () => {
    expect(queryString({ explode: false }, "")).toBe("tags=");
  });

  it("sends a nested object as JSON rather than [object Object]", () => {
    expect(queryString({ name: "where" }, [{ id: 1 }])).toBe('where={"id":1}');
  });

  it.each([
    { expected: "tags=a&tags=b", overrides: {} },
    { expected: "tags=a,b", overrides: { explode: false } },
    { expected: "tags=a|b", overrides: { style: "pipeDelimited" } },
    { expected: "tags=a b", overrides: { style: "spaceDelimited" } },
  ])(
    "leaves a null item out of an array with $overrides",
    ({ expected, overrides }) => {
      // Not `tags=a&tags=null&tags=b`, a filter on the word `null`.
      expect(queryString(overrides, ["a", null, "b"])).toBe(expected);
    },
  );

  it("leaves a null member out of an object, whatever the style", () => {
    const range = { gte: 1, lte: null };

    expect(queryString({}, range)).toBe("gte=1");
    expect(queryString({ explode: false }, range)).toBe("tags=gte,1");
    expect(queryString({ style: "deepObject" }, range)).toBe("tags[gte]=1");
  });

  it.each([{}, { explode: false }, { style: "deepObject" }])(
    "leaves out an array or object of nulls alone, as an empty one, with %o",
    (overrides) => {
      expect(queryString(overrides, [null])).toBe("");
      expect(queryString(overrides, { lte: null })).toBe("");
    },
  );

  it("keeps a null nested inside a member, which is sent as JSON", () => {
    expect(queryString({ name: "where" }, [{ id: null }])).toBe(
      'where={"id":null}',
    );
  });
});

describe("path parameters", () => {
  it("comma-joins an array and percent-encodes each value", () => {
    expect(
      serializePathParameter(parameter({ in: "path" }), ["a b", "c/d"]),
    ).toBe("a%20b,c%2Fd");
  });

  it("pairs an object's keys and values", () => {
    expect(
      serializePathParameter(parameter({ in: "path" }), { role: "admin" }),
    ).toBe("role,admin");
  });

  it("writes an exploded object as key=value", () => {
    expect(
      serializePathParameter(parameter({ explode: true, in: "path" }), {
        role: "admin",
      }),
    ).toBe("role=admin");
  });

  it("prefixes a label style with a dot", () => {
    expect(
      serializePathParameter(parameter({ in: "path", style: "label" }), [
        "a",
        "b",
      ]),
    ).toBe(".a,b");
  });

  it("names the parameter in a matrix style", () => {
    expect(
      serializePathParameter(parameter({ in: "path", style: "matrix" }), [
        "a",
        "b",
      ]),
    ).toBe(";tags=a,b");

    expect(
      serializePathParameter(
        parameter({ explode: true, in: "path", style: "matrix" }),
        ["a", "b"],
      ),
    ).toBe(";tags=a;tags=b");
  });

  it("percent-encodes the keys of an exploded matrix object", () => {
    // Left as written, a key holding `/` added a path segment.
    expect(
      serializePathParameter(
        parameter({ explode: true, in: "path", style: "matrix" }),
        { "a/b": "c d" },
      ),
    ).toBe(";a%2Fb=c%20d");
  });
});

describe("header parameters", () => {
  it("comma-joins an array without percent-encoding", () => {
    expect(
      serializeSimpleParameter(parameter({ in: "header" }), ["a b", "c"]),
    ).toBe("a b,c");
  });

  it("writes an exploded object as key=value pairs", () => {
    expect(
      serializeSimpleParameter(parameter({ explode: true, in: "header" }), {
        a: 1,
        b: 2,
      }),
    ).toBe("a=1,b=2");
  });

  it("leaves a null member out of an array or object", () => {
    expect(
      serializeSimpleParameter(parameter({ in: "header" }), ["a", null, "b"]),
    ).toBe("a,b");
    expect(
      serializeSimpleParameter(parameter({ in: "header" }), { a: 1, b: null }),
    ).toBe("a,1");
    expect(
      serializeSimpleParameter(parameter({ explode: true, in: "header" }), {
        a: 1,
        b: null,
      }),
    ).toBe("a=1");
  });
});

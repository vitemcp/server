import { describe, expect, it } from "vitest";

import {
  fullyMatches,
  matchResourceTemplate,
} from "./matchResourceTemplate.js";

const match = (uriTemplate: string, uri: string) =>
  matchResourceTemplate({ uriTemplate }, uri)?.variables ?? null;

describe("matchResourceTemplate", () => {
  it.each([
    ["pets://list?status=sold&limit=5", { limit: "5", status: "sold" }],
    ["pets://list?limit=5&status=sold", { limit: "5", status: "sold" }],
    ["pets://list?status=sold", { status: "sold" }],
    ["pets://list?page=2&status=sold", { status: "sold" }],
    ["pets://list?status=a%20b&status=c", { status: "a%20b" }],
    ["pets://list?status", { status: "" }],
    ["pets://list", {}],
    ["pets://list/cats?status=sold", null],
    ["pets://lists?status=sold", null],
  ])("matches %s to pets://list{?status,limit}", (uri, variables) => {
    expect(match("pets://list{?status,limit}", uri)).toEqual(variables);
  });

  it("takes the variables of a continuation as of the expression before it", () => {
    expect(
      match("search://{index}{?q}{&page}", "search://docs?page=2"),
    ).toEqual({ index: "docs", page: "2" });
  });

  it.each([
    // A modifier, a query of the template's own, or an expression after the
    // query is matched by the SDK's rules, which want every variable.
    ["pets://list{?tags*}", "pets://list"],
    ["pets://list?kind=cat{&page}", "pets://list?kind=cat"],
    ["pets://list{?status}/all", "pets://list/all"],
    // As is a URI with a fragment.
    ["pets://list{?status}", "pets://list#top"],
  ])("leaves %s to the SDK's rules for %s", (uriTemplate, uri) => {
    expect(match(uriTemplate, uri)).toBeNull();
  });

  it("names a required query argument a URI leaves out", () => {
    const template = {
      arguments: [
        { name: "status", required: true },
        { name: "limit", required: true },
        // A variable the template has no query expression for is never
        // missing, whatever the arguments say.
        { name: "owner", required: true },
      ],
      uriTemplate: "pets://list{?status,limit}",
    };

    expect(matchResourceTemplate(template, "pets://list?limit=5")).toEqual({
      missing: "status",
      variables: { limit: "5" },
    });
    expect(fullyMatches(template, "pets://list?limit=5")).toBe(false);
    expect(fullyMatches(template, "pets://list?status=sold&limit=5")).toBe(
      true,
    );
    expect(fullyMatches(template, "pets://other?status=sold&limit=5")).toBe(
      false,
    );
  });
});

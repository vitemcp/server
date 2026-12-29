import { describe, expect, it } from "vitest";

import type { HttpMethod, HttpRoute } from "./types.js";

import { generateToolNames } from "./naming.js";

const route = (overrides: Partial<HttpRoute> = {}): HttpRoute => ({
  deprecated: false,
  method: "get" as HttpMethod,
  parameters: [],
  path: "/pets",
  responses: {},
  tags: [],
  ...overrides,
});

const namesOf = (
  routes: HttpRoute[],
  override?: Parameters<typeof generateToolNames>[1],
  isTaken?: Parameters<typeof generateToolNames>[2],
): string[] => [...generateToolNames(routes, override, isTaken).values()];

describe("tool naming", () => {
  it("prefers the operationId", () => {
    expect(namesOf([route({ operationId: "listPets" })])).toEqual(["listPets"]);
  });

  it("keeps the hand-written prefix of a generated operationId", () => {
    expect(
      namesOf([route({ operationId: "read_item__items__item_id__get" })]),
    ).toEqual(["read_item"]);
  });

  it("falls back to the summary, then to the method and path", () => {
    expect(namesOf([route({ summary: "Find pet by ID" })])).toEqual([
      "Find_pet_by_ID",
    ]);

    expect(namesOf([route({ path: "/pets/{petId}" })])).toEqual([
      "get_pets_petId",
    ]);
  });

  it("suffixes a collision", () => {
    expect(
      namesOf([
        route({ operationId: "listPets" }),
        route({ operationId: "listPets" }),
        route({ operationId: "listPets" }),
      ]),
    ).toEqual(["listPets", "listPets_2", "listPets_3"]);
  });

  it("does not collide with a document whose own names look suffixed", () => {
    // Checking uniqueness against the base alone would hand both of these the
    // name `listPets_2`, and one tool would be unreachable.
    expect(
      namesOf([
        route({ operationId: "listPets" }),
        route({ operationId: "listPets_2" }),
        route({ operationId: "listPets" }),
      ]),
    ).toEqual(["listPets", "listPets_2", "listPets_3"]);
  });

  it("suffixes a name taken elsewhere, overridden or not", () => {
    // The tools of a server the operations are registered onto, which a tool
    // of the same name would replace.
    const taken = new Set(["listPets", "listPets_2", "ping"]);

    expect(
      namesOf(
        [
          route({ operationId: "listPets" }),
          route({ operationId: "status" }),
          route({ operationId: "addPet" }),
        ],
        { status: "ping" },
        (name) => taken.has(name),
      ),
    ).toEqual(["listPets_3", "ping_2", "addPet"]);
  });

  it("shortens a long name without leaving it ending in a separator", () => {
    const [name] = namesOf([route({ operationId: `${"a".repeat(58)} b` })]);

    expect(name).toHaveLength(58);
    expect(name.endsWith("_")).toBe(false);
  });

  it("takes an override by operationId", () => {
    expect(
      namesOf([route({ operationId: "listPets" })], { listPets: "pets_list" }),
    ).toEqual(["pets_list"]);
  });

  it("reads an override record by its own keys only", () => {
    // Read through the prototype, `toString` found `Object.prototype`'s
    // function rather than no override, and building the server failed.
    const routes = ["toString", "constructor", "valueOf"].map((operationId) =>
      route({ operationId }),
    );

    expect(namesOf(routes, {})).toEqual(["toString", "constructor", "valueOf"]);
    expect(namesOf(routes, { valueOf: "get_value" })).toEqual([
      "toString",
      "constructor",
      "get_value",
    ]);
  });

  it("takes an override function, falling back when it returns nothing", () => {
    expect(
      namesOf(
        [
          route({ method: "get", operationId: "listPets" }),
          route({ method: "post", operationId: "addPet" }),
        ],
        (operation) => (operation.method === "post" ? "create_pet" : undefined),
      ),
    ).toEqual(["listPets", "create_pet"]);
  });

  it("always produces a usable name", () => {
    expect(namesOf([route({ operationId: "***" })])).toEqual(["get_pets"]);
  });

  // Every such tool was called `operation`, `operation_2` and so on
  // (fastmcp#784).
  it("falls back to the method and path for a summary with no usable characters", () => {
    expect(
      namesOf([
        route({ method: "get", path: "/users", summary: "获取用户列表" }),
        route({ method: "post", path: "/users", summary: "创建用户" }),
        route({ method: "get", path: "/orders", summary: "Список заказов" }),
      ]),
    ).toEqual(["get_users", "post_users", "get_orders"]);
  });

  it("falls back from an operationId with no usable characters to the summary, then to the method and path", () => {
    expect(
      namesOf([
        route({
          operationId: "用户列表",
          path: "/users",
          summary: "List users",
        }),
        route({ operationId: "创建用户", path: "/orders", summary: "创建" }),
      ]),
    ).toEqual(["List_users", "get_orders"]);
  });

  it("still takes an override for an operationId with no usable characters", () => {
    expect(
      namesOf([route({ operationId: "用户列表" })], { 用户列表: "listUsers" }),
    ).toEqual(["listUsers"]);
  });

  it("falls back from an override with no usable characters", () => {
    expect(
      namesOf([route({ operationId: "listUsers" })], () => "用户列表"),
    ).toEqual(["listUsers"]);
  });
});

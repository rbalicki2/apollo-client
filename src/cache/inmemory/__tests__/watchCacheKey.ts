import { gql } from "graphql-tag";

import type { Cache } from "@apollo/client/cache";
import { InMemoryCache } from "@apollo/client/cache";

describe("cache.watch broadcast cache key", () => {
  const ITEM = gql`
    query Item($id: ID!) {
      item(id: $id) {
        id
        value
      }
    }
  `;

  const ITEM_BY_FILTER = gql`
    query ItemByFilter($filter: Filter!) {
      itemByFilter(filter: $filter) {
        id
        value
      }
    }
  `;

  const ITEM_NAME = gql`
    query ItemName($id: ID!) {
      item(id: $id) {
        id
        name
      }
    }
  `;

  function makeCache() {
    const cache = new InMemoryCache({
      typePolicies: {
        Query: {
          fields: {
            item(_, { args, toReference }) {
              return toReference({
                __typename: "Item",
                id: String(args!.id),
              });
            },
            itemByFilter(_, { args, toReference }) {
              return toReference({
                __typename: "Item",
                id: args!.filter.ids[0],
              });
            },
          },
        },
      },
    });
    for (const id of ["1", "2"]) {
      cache.writeFragment({
        id: cache.identify({ __typename: "Item", id })!,
        fragment: gql`
          fragment ItemValue on Item {
            id
            name
            value
          }
        `,
        data: { __typename: "Item", id, name: "item " + id, value: 0 },
      });
    }
    return cache;
  }

  function writeValue(cache: InMemoryCache, id: string, value: number) {
    cache.modify({
      id: cache.identify({ __typename: "Item", id }),
      fields: { value: () => value },
    });
  }

  function watch(
    cache: InMemoryCache,
    options: Omit<Cache.WatchOptions, "callback">
  ) {
    const results: unknown[] = [];
    const watch: Cache.WatchOptions = {
      ...options,
      callback(diff) {
        results.push(diff.result);
      },
    };
    cache.watch(watch);
    return { watch, results };
  }

  const item = (id: string, value: number) => ({
    item: { __typename: "Item", id, value },
  });

  it("broadcasts to a watch whose options do not change, across optimistic layers", () => {
    const cache = makeCache();
    const { results } = watch(cache, {
      query: ITEM,
      variables: { id: "1" },
      optimistic: true,
      immediate: true,
    });

    writeValue(cache, "1", 1);
    writeValue(cache, "2", 2);
    cache.recordOptimisticTransaction(
      (proxy) => writeValue(proxy as InMemoryCache, "1", 10),
      "layer"
    );
    cache.removeOptimistic("layer");

    expect(results).toEqual([
      item("1", 0),
      item("1", 1),
      item("1", 10),
      item("1", 1),
    ]);
  });

  it("broadcasts optimistic layers to an optimistic watch registered inside batch({ optimistic: false })", () => {
    const cache = makeCache();
    let results!: unknown[];
    cache.batch({
      optimistic: false,
      update(cache) {
        ({ results } = watch(cache, {
          query: ITEM,
          variables: { id: "1" },
          optimistic: true,
          immediate: true,
        }));
      },
    });

    cache.recordOptimisticTransaction(
      (proxy) => writeValue(proxy as InMemoryCache, "1", 10),
      "layer"
    );

    expect(results).toEqual([item("1", 0), item("1", 10)]);
  });

  it.each([
    {
      option: "variables (replaced)",
      options: { query: ITEM, variables: { id: "1" }, optimistic: true },
      change: (w: Cache.WatchOptions) => {
        w.variables = { id: "2" };
      },
      write: (cache: InMemoryCache) => writeValue(cache, "2", 2),
      expected: [item("1", 0), item("2", 2)],
    },
    {
      option: "query (replaced)",
      options: { query: ITEM, variables: { id: "1" }, optimistic: true },
      change: (w: Cache.WatchOptions) => {
        w.query = ITEM_NAME;
      },
      write: (cache: InMemoryCache) =>
        cache.modify({
          id: cache.identify({ __typename: "Item", id: "1" }),
          fields: { name: () => "renamed" },
        }),
      expected: [
        item("1", 0),
        { item: { __typename: "Item", id: "1", name: "renamed" } },
      ],
    },
    {
      option: "id (replaced)",
      options: {
        query: gql`
          query ItemValue {
            value
          }
        `,
        id: "Item:1",
        optimistic: true,
        returnPartialData: true,
      },
      change: (w: Cache.WatchOptions) => {
        w.id = "Item:2";
      },
      write: (cache: InMemoryCache) => writeValue(cache, "2", 2),
      expected: [
        { __typename: "Item", value: 0 },
        { __typename: "Item", value: 2 },
      ],
    },
    {
      option: "optimistic (replaced)",
      options: { query: ITEM, variables: { id: "1" }, optimistic: false },
      change: (w: Cache.WatchOptions, cache: InMemoryCache) => {
        cache.recordOptimisticTransaction(
          (proxy) => writeValue(proxy as InMemoryCache, "1", 10),
          "layer"
        );
        w.optimistic = true;
      },
      write: (cache: InMemoryCache) => writeValue(cache, "2", 2),
      expected: [item("1", 0), item("1", 10)],
    },
  ])(
    "uses a watch's changed $option",
    ({ options, change, write, expected }) => {
      const cache = makeCache();
      const w = watch(cache, { ...options, immediate: true });

      change(w.watch, cache);
      write(cache);

      expect(w.results).toEqual(expected);
    }
  );

  it("uses variables mutated in place: a changed and a removed property", () => {
    const cache = makeCache();
    const variables: Record<string, unknown> = { id: "1" };
    const { results } = watch(cache, {
      query: ITEM,
      variables,
      optimistic: true,
      immediate: true,
    });

    variables.id = "2";
    writeValue(cache, "2", 2);
    delete variables.id;
    writeValue(cache, "1", 1);

    expect(results).toEqual([item("1", 0), item("2", 2), { item: {} }]);
  });

  it("uses nested variables mutated in place", () => {
    const cache = makeCache();
    const filter = { ids: ["1"] };
    const { results } = watch(cache, {
      query: ITEM_BY_FILTER,
      variables: { filter },
      optimistic: true,
      immediate: true,
    });

    filter.ids[0] = "2";
    writeValue(cache, "2", 2);

    expect(results).toEqual([
      { itemByFilter: item("1", 0).item },
      { itemByFilter: item("2", 2).item },
    ]);
  });

  it("uses a Date variable mutated in place", () => {
    const cache = makeCache();
    const id = Object.assign(new Date(1), {
      toString(this: Date) {
        return String(this.getTime());
      },
    });
    const { results } = watch(cache, {
      query: ITEM,
      variables: { id },
      optimistic: true,
      immediate: true,
    });

    id.setTime(2);
    writeValue(cache, "2", 2);

    expect(results).toEqual([item("1", 0), item("2", 2)]);
  });
});

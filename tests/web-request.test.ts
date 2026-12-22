import { expect, it, vi } from "vitest";
import * as options from "../src/control-options.js";
import { visibleWidth } from "@earendil-works/pi-tui";
import { joinLine } from "../src/display.js";
import { interpretToolSummary, toolSummaryLine } from "../src/tool-summary.js";

function webRequest(parameters: unknown, args: unknown) {
  const {target} = interpretToolSummary({toolName: "web_run", parameters, request: {args, complete: true, source: "recorded"},
    result: undefined, lifecycle: {kind: "native", phase: "running"}});
  return target.kind === "web" ? target.request : undefined;
}

const string = {type: "string"};
const number = {type: "number"};
const section = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({type: "array", items: {type: "object", required, properties}});
const queries = section({q: string, domains: {type: "array", items: string}, recency: number}, ["q"]);
const properties = {
  search_query: queries, image_query: queries, open: section({ref_id: string, lineno: number}, ["ref_id"]),
  click: section({ref_id: string, id: number}), find: section({ref_id: string, pattern: string}),
  settings: {type: "object", properties: {search_context_size: {anyOf: [{const: "low"}, {const: "high"}]}}},
  response_length: {anyOf: [{const: "short"}, {const: "long"}]}, news_search: section({q: string}),
};
const schema = {type: "object", properties};
const q = {q: "same query"};

it("counts requested occurrences, not distinct targets, options, empty sections or results", () => {
  const request = webRequest(schema, {search_query: [q, q], image_query: [q], open: [],
    click: [{ref_id: "r", id: 0}], find: [{ref_id: "r", pattern: "text"}],
    settings: {search_context_size: "high"}, response_length: "short", max_output_tokens: 100});
  expect(request?.otherInput).toBe(false);
  expect(request?.query).toBeUndefined();
  expect(request?.actions).toHaveLength(4);
  expect(request?.actions).toEqual(expect.arrayContaining([
    {kind: "search_query", count: 2}, {kind: "image_query", count: 1},
    {kind: "click", count: 1}, {kind: "find", count: 1},
  ]));
  expect(webRequest(schema, {image_query: [{...q, recency: 1, domains: ["example.org"]}]}))
    .toEqual({actions: [{kind: "image_query", count: 1}], query: q.q, otherInput: false});
});

it("counts integer link IDs and qualifies empty sections without a matching declaration", () => {
  const click = section({ref_id: string, id: {type: "integer"}});
  const args = {click: [{ref_id: "r", id: 0}], open: []};
  for (const open of [undefined, string, section({ref_id: number}), properties.open]) {
    const parameters = {type: "object", properties: {click, ...(open ? {open} : {})}};
    expect(webRequest(parameters, args)).toMatchObject({actions: [{kind: "click", count: 1}], otherInput: open !== properties.open});
  }
  const row = interpretToolSummary({toolName: "browse", parameters: {...schema, properties: {...properties, click}},
    request: {args, complete: true, source: "recorded"}, result: undefined,
    lifecycle: {kind: "native", phase: "settled"}});
  expect(row.operation).toBe("web");
});

it("uses the same declared section to select web mode and interpret its items", () => {
  const click = section({ref_id: string, id: number});
  const inspect = vi.spyOn(options, "inspectControls");
  try {
    const row = interpretToolSummary({toolName: "web_run", parameters: {type: "object", properties: {click}},
      request: {args: {click: [{ref_id: "r", id: 0}]}, complete: true, source: "recorded"}, result: undefined,
      lifecycle: {kind: "native", phase: "settled"}});
    expect(row).toMatchObject({operation: "web", target: {kind: "web", request: {actions: [{kind: "click", count: 1}]}}});
    expect(inspect.mock.calls.filter(([fields]) => fields === click.items)).toHaveLength(1);
  } finally { inspect.mockRestore(); }
});

it("counts active sections through nullable options without dropping other inputs", () => {
  const search = {...section({q: string, recency: {type: ["number", "null"]}}), type: ["array", "null"]};
  const parameters = {type: "object", properties: {search_query: search, image_query: {...search, default: []},
    response_length: {anyOf: [string, {type: "null"}]},
    settings: {anyOf: [{type: "null"}, {type: "object", properties: {search_context_size: {type: ["string", "null"]}}}]}}};
  const args = {search_query: [{...q, recency: null}], response_length: null, settings: {search_context_size: null}};
  const expected = {actions: [{kind: "search_query", count: 1}], query: q.q, otherInput: false};
  expect(webRequest(parameters, args)).toEqual(expected);
  expect(webRequest(parameters, {...args, image_query: null})).toEqual(expected);
  expect(webRequest(parameters, {...args, future: null})).toEqual({...expected, otherInput: true});
  expect(webRequest(schema, {...args, image_query: null})).toEqual(expected);
  expect(webRequest(schema, {search_query: [{...q, domains: null}], open: null})).toEqual(expected);
});

it("qualifies a search unless its extra field is valid display metadata", () => {
  const marker = {...string, description: "[pi-transcript-ui intent] Purpose"};
  const search = (displaySummary: unknown) => webRequest({...schema, properties: {...properties, displaySummary}},
    {search_query: [q], displaySummary: "note"});
  expect(search({anyOf: [marker, {type: "null"}]})?.otherInput).toBe(false);
  for (const field of [
    {...string, description: "Not [pi-transcript-ui intent] metadata"},
    {...marker, enum: ["other"]}, {...marker, default: false},
  ]) {
    expect(search(field)).toEqual({actions: [{kind: "search_query", count: 1}], query: q.q, otherInput: true});
  }
});

it("only assumes omission where Pi walks the declared container directly", () => {
  const search = section({q: string, recency: number}, ["q"]);
  const settings = {type: "object", properties: {search_context_size: string}};
  const wrap = (field: unknown) => ({anyOf: [field, {type: "null"}]});
  for (const [search_query, options, otherInput] of [[search, settings, false], [wrap(search), settings, true],
    [search, wrap(settings), true]] as const) {
    const parameters = {type: "object", properties: {search_query, settings: options}};
    expect(webRequest(parameters, {search_query: [{...q, recency: null}], settings: {search_context_size: null}}))
      .toMatchObject({otherInput, query: q.q});
  }
});

it("keeps known requests but qualifies unrecognized sections, items and modifiers", () => {
  for (const extra of [{news_search: [q]}, {video_query: [q]}, {flag: false}, {click: [{ref_id: "r"}]},
    {find: [{ref_id: "r", pattern: null}]}, {search_query: 1}, {settings: {new_mode: false}}]) {
    expect(webRequest(schema, {...extra, open: [{ref_id: "r", lineno: 1}]}))
      .toEqual({actions: [{kind: "open", count: 1}], otherInput: true, query: undefined});
  }
  expect(webRequest(schema, {search_query: [null, {...q, extra: 1}, {q: " "}]}))
    .toEqual({actions: [{kind: "search_query", count: 1}], query: q.q, otherInput: true});
});

it("does not guess operations from field names or incompatible declarations", () => {
  for (const args of [{}, {response_length: "long"}, {search_query: []}, {news_search: [q]}, {image_query: [{}]}]) {
    expect(webRequest(schema, args)).toBeUndefined();
  }
  const changed = {type: "object", properties: {...properties, search_query: section({q: number})}};
  expect(webRequest(changed, {search_query: [q]})).toBeUndefined();
  expect(webRequest(changed, {search_query: [q], image_query: [q]}))
    .toEqual({actions: [{kind: "image_query", count: 1}], query: q.q, otherInput: true});
  expect(webRequest({...schema, oneOf: []}, {image_query: [q]})).toBeUndefined();
});

it("fits qualified requests on one line and withholds unfinished Code previews", () => {
  const args = {search_query: [{q: "검색\n예시 🧪"}], video_query: [{q: "unrecognized"}]};
  const row = (complete: boolean) => interpretToolSummary({toolName: "web_run", parameters: schema,
    request: {args, complete, source: "preview"}, preview: JSON.stringify(args), result: undefined,
    lifecycle: {kind: "activity", status: "ok", parentFinal: true}});
  expect(joinLine(toolSummaryLine(row(false)))).toBe("▸ web_run");

  const summary = row(true);
  for (const captionFormat of ["activity", "call"] as const) {
    const toolRow = {style: "pi", expanded: false, failureEmphasis: "whole-summary", captionFormat} as const;
    const render = (width: number) => joinLine(toolSummaryLine(summary, {layout: {width, toolRow}}));
    expect(render(90)).toContain('other input + 1 search "검색 예시 🧪"');
    for (const width of [1, 19, 26, 41, 47, 52, 90]) {
      const line = render(width);
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      expect(line).not.toMatch(/unrecognized|\n/);
    }
  }
});

it("keeps strict literal alternatives and checks declared modifiers without losing valid queries", () => {
  const option = (values: string[]) => ({anyOf: [{anyOf: values.map(value => ({...string, const: value}))}, {type: "null"}]});
  const settings = {type: "object", properties: {search_context_size: option(["low", "medium", "high"])}};
  const response_length = option(["short", "medium", "long"]);
  const search = (args: Record<string, unknown>, extra = {}) => webRequest({type: "object",
    properties: {search_query: queries, response_length, settings, ...extra}}, {search_query: [q], ...args});
  for (const value of [null, "medium", "bogus"]) {
    const expected = {query: q.q, otherInput: value === "bogus"};
    expect(search({response_length: value})).toMatchObject(expected);
    expect(search({settings: {search_context_size: value}})).toMatchObject(expected);
  }
  expect(search({}, {response_length: {anyOf: [{...string, default: 3}, {type: "null"}]}}))
    .toMatchObject({query: q.q, otherInput: true});
  expect(search({max_output_tokens: 3}, {max_output_tokens: {...number, minimum: 10}})?.otherInput).toBe(true);
  const domains = {type: "array", items: number};
  expect(search({search_query: [{...q, domains: ["pi.org"]}]}, {search_query: section({q: string, domains}, ["q"])}))
    .toMatchObject({query: q.q, otherInput: true});
  for (const recency of [-1, 0, 5]) {
    expect(search({search_query: [{...q, recency}]}, {search_query: section({q: string, recency: {...number, maximum: 3}}, ["q"])}))
      .toMatchObject({query: q.q, otherInput: recency !== 0});
  }
});

it("checks domain list constraints and defaults without replacing supplied filters", () => {
  const domains = {type: ["array", "null"], items: string, minItems: 1, maxItems: 1, default: [2]};
  const search_query = section({q: string, domains}, ["q"]);
  for (const filter of [null, [], ["pi.org"], ["pi.org", "example.org"]]) {
    expect(webRequest({type: "object", properties: {search_query}}, {search_query: [{...q, domains: filter}]}))
      .toMatchObject({query: q.q, otherInput: filter?.length !== 1});
  }
});

it("keeps partial web coverage when a non-session option shares a shell field name", () => {
  const parameters = {type: "object", required: ["session_id"], properties: {
    search_query: queries, session_id: number, binary: {type: "boolean"},
  }};
  const row = interpretToolSummary({toolName: "web_run", parameters,
    request: {args: {search_query: [q], session_id: 7}, complete: true, source: "recorded"}, result: undefined,
    lifecycle: {kind: "native", phase: "settled"}});
  expect(row.operation).toBe("web");
  expect(joinLine(toolSummaryLine(row))).toContain('other input + 1 search "same query"');
});

it("uses the enclosing web object to decide whether an undeclared modifier can be understood", () => {
  const search = section({q: string});
  for (const additionalProperties of [true, false]) {
    const check = (args: Record<string, unknown>, fields: Record<string, unknown>, open: boolean) =>
      webRequest({type: "object", additionalProperties: open, properties: {search_query: search, ...fields}},
        {search_query: [q], ...args});
    const expected = {query: q.q, otherInput: !additionalProperties};
    expect(check({max_output_tokens: 0}, {}, additionalProperties)).toMatchObject(expected);
    expect(check({settings: {search_context_size: "low"}},
      {settings: {type: "object", properties: {}, additionalProperties}}, !additionalProperties)).toMatchObject(expected);
    for (const modifier of [{recency: 1}, {domains: ["pi.org"]}]) {
      expect(check({search_query: [{...q, ...modifier}]},
        {search_query: {...search, items: {...search.items, additionalProperties}}}, !additionalProperties)).toMatchObject(expected);
    }
  }
  expect(webRequest(schema, {search_query: [q], max_output_tokens: -1})).toMatchObject({query: q.q, otherInput: true});
});

it("checks implicit defaults separately from explicit web requests after strict conversion", () => {
  for (const reverse of [false, true]) {
    const wrap = (field: unknown) => ({anyOf: reverse ? [{type: "null"}, field] : [field, {type: "null"}]});
    const domains = wrap({type: "array", items: string, default: []});
    const settings = wrap({type: "object", properties: {search_context_size: wrap(string)},
      required: ["search_context_size"], default: {}});
    const search = section({q: string, domains});
    const request = (value: unknown, options: unknown, fallback: unknown[] = []) =>
      webRequest({type: "object", required: ["search_query", "settings"], properties: {
        settings, search_query: wrap({...search, default: fallback}), open: properties.open,
      }}, {search_query: value, settings: options, open: [{ref_id: "r"}]});
    for (const filter of [null, ["pi.org"]]) {
      const explicit = request([{...q, domains: filter}], null, [q]);
      expect(explicit?.otherInput).toBe(false);
      expect(explicit?.actions).toContainEqual({kind: "search_query", count: 1});
    }
    expect(request(null, null)).toMatchObject({actions: [{kind: "open", count: 1}], otherInput: false});
    expect(request(null, null, [q])).toMatchObject({actions: [{kind: "open", count: 1}], otherInput: true});
    expect(request(null, {})).toMatchObject({otherInput: true});
  }
});

it("requires a link index to count a click, but not a line number to identify a page", () => {
  const page = {ref_id: "doc"};
  for (const index of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const click = [{...page, id: index}];
    expect(webRequest(schema, {click})).toBeUndefined();
    expect(webRequest(schema, {click, open: [page]})).toMatchObject({actions: [{kind: "open", count: 1}], otherInput: true});
    expect(webRequest(schema, {open: [{...page, lineno: index}]}))
      .toMatchObject({actions: [{kind: "open", count: 1}], otherInput: true});
  }
  expect(webRequest(schema, {open: [{...page, lineno: 0}], search_query: [{...q, recency: 0.5}]}))
    .toMatchObject({otherInput: false});
});

it("checks uniqueness within a web section without merging requested actions", () => {
  const parameters = {...schema, properties: {...properties, search_query: {...queries, uniqueItems: true}}};
  const domains = ["a.org", "b.org"];
  const first = {...q, domains};
  const check = (next: unknown) => webRequest(parameters, {search_query: [first, next], image_query: [first]});

  expect(check({domains: [...domains], ...q, recency: null})).toMatchObject({
    actions: expect.arrayContaining([{kind: "search_query", count: 2}, {kind: "image_query", count: 1}]), otherInput: true,
  });
  expect(check({...q, domains: ["b.org", "a.org"]})).toMatchObject({otherInput: false});
});

it("keeps evidenced items when a section or its domain filter violates array constraints", () => {
  const domains = {type: "array", items: string, uniqueItems: true};
  const search_query = {...section({q: string, domains}, ["q"]), minItems: 1, maxItems: 1};
  const check = (items: unknown[]) => webRequest({...schema, properties: {...properties, search_query}},
    {search_query: items, image_query: [q]});
  expect(check([])).toMatchObject({actions: [{kind: "image_query", count: 1}], otherInput: true});
  expect(check([q, q])).toMatchObject({actions: expect.arrayContaining([{kind: "search_query", count: 2}]), otherInput: true});
  for (const domains of [["a.org", "a.org"], ["a.org", " "]]) {
    expect(check([{...q, domains}])).toMatchObject({otherInput: true});
  }
  expect(check([{...q, domains: ["a.org", "b.org"]}])).toMatchObject({otherInput: false});
});

it("does not mistake an unresolved control for a known omission in web items", () => {
  for (const future of [{$ref: "#/$defs/missing"}, {$ref: "#/properties/response_length"}]) {
    const search_query = section({q: string, future}, ["q"]);
    const parameters = {...schema, properties: {search_query, response_length: {...string, default: "long"}}};
    expect(webRequest(parameters, {search_query: [q], response_length: "short"}))
      .toEqual({query: q.q, otherInput: true, actions: [{kind: "search_query", count: 1}]});
  }
});

it("keeps the search when a local definition supplies an unrecognized default", () => {
  const future = {$ref: "#/$defs/option"};
  for (const field of [{future}, {settings: {type: "object", properties: {future}}}, {search_query: section({q: string, future}, ["q"])}]) {
    const parameters = {...schema, properties: {...properties, ...field}};
    const args = {search_query: [q], settings: {}};
    for (const option of [number, {...number, default: 0}]) {
      expect(webRequest({...parameters, $defs: {option}}, args)).toMatchObject({query: q.q, otherInput: "default" in option});
    }
  }
});

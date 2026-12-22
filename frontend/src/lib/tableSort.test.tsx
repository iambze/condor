// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { sortRows, useSort } from "./tableSort";

type Row = { name: string | null; n: number | null };
const getters = { name: (r: Row) => r.name, n: (r: Row) => r.n };
const rows: Row[] = [
  { name: "b", n: 2 },
  { name: "a", n: null },
  { name: "c", n: 10 },
];

describe("sortRows", () => {
  it("sorts numbers both ways and always sinks missing values", () => {
    expect(sortRows(rows, { key: "n", asc: true }, getters).map((r) => r.n)).toEqual([2, 10, null]);
    expect(sortRows(rows, { key: "n", asc: false }, getters).map((r) => r.n)).toEqual([10, 2, null]);
  });
  it("sorts text naturally", () => {
    const r = [{ name: "x10", n: 0 }, { name: "x2", n: 0 }];
    expect(sortRows(r, { key: "name", asc: true }, getters).map((x) => x.name)).toEqual(["x2", "x10"]);
  });
  it("keeps the order when the key has no getter, and never mutates", () => {
    const out = sortRows(rows, { key: "none" as "n", asc: true }, {});
    expect(out).toEqual(rows);
    expect(out).not.toBe(rows);
  });
});

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

describe("useSort", () => {
  it("starts a column on its natural order, then flips it", () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    function Probe() {
      const { sort, toggle } = useSort<"name" | "n">({ key: "n", asc: false }, ["name"]);
      return (
        <div>
          <output>{`${sort.key}:${sort.asc ? "asc" : "desc"}`}</output>
          <button id="name" onClick={() => toggle("name")} />
          <button id="n" onClick={() => toggle("n")} />
        </div>
      );
    }
    const el = document.createElement("div");
    const root = createRoot(el);
    act(() => root.render(<Probe />));
    const state = () => el.querySelector("output")!.textContent;
    const click = (id: string) => act(() => (el.querySelector(`#${id}`) as HTMLElement).click());
    click("name");
    expect(state()).toBe("name:asc"); // text: A→Z
    click("name");
    expect(state()).toBe("name:desc");
    click("n");
    expect(state()).toBe("n:desc"); // number: high→low
    act(() => root.unmount());
  });
});

import { expect, test } from "vitest";
import { computeView } from "../src/harness/apps.js";

test.each(["table", "board"])("%s keeps configured, unknown, and unassigned lane order", (type) => {
  const table = {
    columns: [
      { id: "status", type: "select", options: ["Open", "", "Open", "Unused"] },
      { id: "rank", type: "number" },
    ],
  };
  const rows = [
    { id: "a", values: { status: "Open", rank: 1 } },
    { id: "b", values: { status: "Old", rank: 2 } },
    { id: "c", values: { status: "", rank: 3 } },
    { id: "d", values: { status: "Other", rank: 4 } },
    { id: "e", values: { status: "Open", rank: 5 } },
    { id: "f", values: { status: null, rank: 6 } },
    { id: "g", values: { rank: 7 } },
  ];

  const result = computeView({ type, groupBy: "status", sort: "-rank" }, table, rows);

  expect(result.rows).toEqual([...rows].reverse());
  expect(result.lanes).toEqual([
    { key: "Open", rows: [rows[4], rows[0]] },
    { key: "", rows: [] },
    { key: "Open", rows: [] },
    { key: "Unused", rows: [] },
    { key: "Other", rows: [rows[3]] },
    { key: "Old", rows: [rows[1]] },
    { key: null, rows: [rows[6], rows[5], rows[2]] },
  ]);
});

test("a grouped table keeps first-seen text labels and every row at the 5,000-row limit", () => {
  const table = { columns: [{ id: "label", type: "text" }] };
  const distinct = Array.from({ length: 4_999 }, (_, id) => ({
    id,
    values: { label: id === 1 ? "__proto__" : `Label ${id}` },
  }));
  const repeat = { id: 4_999, values: { label: distinct[0].values.label } };
  const rows = [...distinct, repeat];

  const result = computeView({ type: "table", groupBy: "label" }, table, rows);

  expect(result.rows).toEqual(rows);
  expect(result.lanes).toEqual(distinct.map((row, index) => ({
    key: row.values.label,
    rows: index === 0 ? [row, repeat] : [row],
  })));
});

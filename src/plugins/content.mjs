/* Sätteri hast plugins for the guide's content pages. */
import { defineHastPlugin } from "satteri";

/* `## Heading \{#custom-id}` sets an explicit id. Runs before Astro's own
   heading-ids plugin, which keeps an existing id instead of slugging. Used
   where a pre-migration id differs from the auto slug, so old #links work. */
const ID = /\s*\{#([\w-]+)\}\s*$/;
export const headingIds = defineHastPlugin({
  name: "heading-ids-explicit",
  element: {
    filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
    visit(node, ctx) {
      const last = node.children[node.children.length - 1];
      const m = last?.type === "text" && last.value.match(ID);
      if (!m) return;
      ctx.replaceNode(last, { type: "text", value: last.value.slice(0, m.index) });
      ctx.setProperty(node, "id", m[1]);
    },
  },
});

/* Off-site links open in a new tab. */
export const externalLinks = defineHastPlugin({
  name: "external-links",
  element: {
    filter: ["a"],
    visit(node, ctx) {
      if (!/^https?:\/\//.test(String(node.properties?.href ?? ""))) return;
      ctx.setProperty(node, "target", "_blank");
      ctx.setProperty(node, "rel", ["noopener", "noreferrer"]);
    },
  },
});

/* Give Markdown medical comparison tables explicit header relationships.
   Column scopes are always safe. Body-row headers are added only where the
   source marks the first cell as bold. Raw MDX tables carry scopes inline. */
export const tableSemantics = defineHastPlugin({
  name: "table-semantics",
  element: { filter: ["table"], visit: markTableHeaders },
  mdxJsxFlowElement: { filter: ["table"], visit: markTableHeaders },
});

function markTableHeaders(node, ctx) {
  const walk = (current, inHead = false) => {
    if (current.tagName === "th" && inHead) ctx.setProperty(current, "scope", "col");
    if (current.tagName === "tr") {
      const cells = (current.children ?? []).filter((c) => c.tagName === "th" || c.tagName === "td");
      const first = cells[0];
      if (first?.tagName === "th") {
        const span = Number(first.properties?.colSpan ?? 1);
        ctx.setProperty(first, "scope", span > 1 ? "rowgroup" : "row");
      }
    }
    for (const child of current.children ?? []) walk(child, inHead || current.tagName === "thead");
  };
  walk(node);

  const bodyRows = [];
  const collectBodyRows = (current, inBody = false) => {
    if (current.tagName === "tr" && inBody) bodyRows.push(current);
    for (const child of current.children ?? []) collectBodyRows(child, inBody || current.tagName === "tbody");
  };
  collectBodyRows(node);

  for (const row of bodyRows) {
    const first = (row.children ?? []).find((c) => c.tagName === "td");
    if (!first) continue;
    const marked = (first.children ?? []).some((c) => c.tagName === "strong");
    if (!marked) continue;
    ctx.replaceNode(first, {
      ...first,
      tagName: "th",
      properties: { ...first.properties, scope: "row" },
    });
  }
}

/* Wide tables scroll sideways inside a wrapper instead of the whole page.
   The wrapper is focusable so keyboard users can scroll it too, and is a
   labelled region named after the section it sits in (names must be unique
   on a page). A factory, so the heading tracking starts fresh per page. */
const textOf = (node) =>
  node.type === "text" ? node.value : (node.children ?? []).map(textOf).join("");
export const tableWrap = () => {
  let section = "";
  const used = new Map();
  const label = () => {
    const base = section ? `Table: ${section}` : "Table";
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return n > 1 ? `${base} (${n})` : base;
  };
  const wrap = (node, ctx) =>
    ctx.wrapNode(node, {
      type: "element",
      tagName: "div",
      properties: { className: ["table-wrap"], tabIndex: 0, role: "region", ariaLabel: label() },
      children: [],
    });
  return defineHastPlugin({
    name: "table-wrap",
    element: {
      filter: ["h2", "h3", "table"],
      visit(node, ctx) {
        if (node.tagName === "table") return wrap(node, ctx);
        section = textOf(node).replace(ID, "").trim();
      },
    },
    mdxJsxFlowElement: { filter: ["table"], visit: wrap },
  });
};

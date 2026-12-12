import type { Card, Change } from "../model";

export function retainHistory<T extends { changes: Change[] }>(stack: T[], deltas?: Change[]) {
  const updated = deltas && new Set(deltas.map(changeKey));
  const referenced = new Set(deltas?.flatMap(graphDependencies));
  // Snapshots on the older side may include the drawing half of the same edit.
  for (let index = stack.length - 1; index >= 0; index--) {
    if (stack[index].changes.some((change) => !updated || updated.has(changeKey(change))
      || graphDependencies(change).some((key) => updated.has(key))
      || (change.type === "removeNode" && referenced.has(cardKey(change.id))))) {
      return stack.slice(index + 1);
    }
  }
  return stack;
}

const cardKey = (id: string) => `card:${id}`;
const edgeKey = (id: string) => `edge:${id}`;

function changeKey(change: Change) {
  switch (change.type) {
    case "setNode": return cardKey(change.node.id);
    case "removeNode": return cardKey(change.id);
    case "setEdge": return edgeKey(change.edge.id);
    case "removeEdge": return edgeKey(change.id);
  }
}

function graphDependencies(change: Change) {
  if (change.type === "setNode" && change.node.parent) return [cardKey(change.node.parent)];
  if (change.type === "setEdge") return [cardKey(change.edge.from), cardKey(change.edge.to)];
  return [];
}

export type CardDraft = { original: Card; card: Card; fresh: boolean };

const editable = ["title", "description", "kind", "status", "priority", "x", "y", "width", "height", "parent"] as const;

export function mergeCardDraft(original: Card, draft: Card, current: Card): Card {
  const changed = editable.filter((field) => original[field] !== draft[field]);
  return { ...current, ...Object.fromEntries(changed.map((field) => [field, draft[field]])) };
}

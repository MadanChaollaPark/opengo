export function graphHeightLimits(viewportHeight, availableHeight, boardControls, narrow) {
  const min = 82;
  const max = narrow ? 380 : Math.max(min, Math.min(420,
    Math.floor(availableHeight - boardControls - viewportHeight * .6)));
  const preferred = Math.min(max, Math.max(min, Math.round(viewportHeight * .154)));
  return { min, max, preferred };
}

export function treeScrollOffset(nodeStart, offset, viewport, content, alignColumns = false) {
  const max = Math.max(0, content - viewport);
  const margin = 35;
  const nodeSize = 24;
  const nodeEnd = nodeStart + nodeSize;
  if (nodeStart - margin >= offset && nodeEnd + margin <= offset + viewport) return offset;
  const padding = Math.max(0, Math.min(4, (viewport - nodeSize) / 2));
  const first = Math.max(0, nodeEnd + padding - viewport);
  const last = Math.min(max, nodeStart - padding);
  const center = nodeStart + nodeSize / 2 - viewport / 2;
  if (alignColumns && center > 0) {
    // Leave a gap before the first full node and use the trailing space at the end of the tree.
    const inset = 5;
    const firstColumn = Math.ceil((first - inset) / margin);
    const lastColumn = Math.floor((last - inset) / margin);
    if (firstColumn <= lastColumn) {
      const column = Math.round((center - inset) / margin);
      return Math.max(firstColumn, Math.min(lastColumn, column)) * margin + inset;
    }
  }
  return Math.max(0, Math.min(max, Math.max(first, Math.min(last, Math.round(center)))));
}

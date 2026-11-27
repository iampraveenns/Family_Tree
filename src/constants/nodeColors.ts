/**
 * Node Color Theme Palettes for Genealogy Member Nodes
 * Features soft pastel palettes with high-readability text.
 * The default yellow palette is a soft, pale butter-yellow pastel (#FFF8D6)
 * matching the low-contrast pastel aesthetic of the other variants.
 */

export interface NodeColorPalette {
  id: string;
  name: string;
  background: string;
  border: string;
  text: string;
  accent: string;
  dot: string;
  chipBg: string;
}

export const BUTTER_YELLOW_COLOR: NodeColorPalette = {
  id: 'yellow',
  name: 'Butter Yellow',
  background: '#FFF8D6',
  border: '#F5E7A3',
  text: '#263449',
  accent: '#D4B83E',
  dot: '#F5E7A3',
  chipBg: '#FEF9C3',
};

export const DEFAULT_NODE_COLOR: NodeColorPalette = BUTTER_YELLOW_COLOR;

export const NODE_COLOR_PALETTES: Record<string, NodeColorPalette> = {
  yellow: BUTTER_YELLOW_COLOR,
};

export const ALL_NODE_COLOR_PALETTES: NodeColorPalette[] = [BUTTER_YELLOW_COLOR];

/**
 * Resolves the node color palette, strictly defaulting to the universal soft Butter Yellow palette (#FFF8D6).
 */
export function getNodeColorPalette(_colorKey?: string | null): NodeColorPalette {
  return BUTTER_YELLOW_COLOR;
}

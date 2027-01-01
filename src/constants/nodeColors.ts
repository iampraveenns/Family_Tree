/**
 * Node Color Theme Palettes for Genealogy Member Nodes
 * Default executive theme: crisp pure white (#FFFFFF) background with sharp black (#000000)
 * border and high-contrast typography for maximum legibility in customer demos.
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

export const EXECUTIVE_WHITE_COLOR: NodeColorPalette = {
  id: 'white',
  name: 'Classic White',
  background: '#FFFFFF',
  border: '#000000',
  text: '#000000',
  accent: '#111827',
  dot: '#111827',
  chipBg: '#F3F4F6',
};

// Backwards-compatible alias kept for any existing imports
export const BUTTER_YELLOW_COLOR: NodeColorPalette = EXECUTIVE_WHITE_COLOR;

export const DEFAULT_NODE_COLOR: NodeColorPalette = EXECUTIVE_WHITE_COLOR;

export const NODE_COLOR_PALETTES: Record<string, NodeColorPalette> = {
  white: EXECUTIVE_WHITE_COLOR,
  yellow: EXECUTIVE_WHITE_COLOR,
};

export const ALL_NODE_COLOR_PALETTES: NodeColorPalette[] = [EXECUTIVE_WHITE_COLOR];

/**
 * Resolves the node color palette, defaulting to the crisp white & black executive palette.
 */
export function getNodeColorPalette(_colorKey?: string | null): NodeColorPalette {
  return EXECUTIVE_WHITE_COLOR;
}

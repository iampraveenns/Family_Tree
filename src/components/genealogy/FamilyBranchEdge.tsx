import React from 'react';
import { BaseEdge, EdgeProps, getSmoothStepPath, Position } from 'reactflow';

export interface FamilyBranchEdgeData {
  /**
   * Explicit vertical Y coordinate for the horizontal sibling bus segment,
   * placed squarely inside the open gap below parent cards so lines never
   * touch, graze, or hide behind parent card borders or rounded corners.
   */
  midY?: number;
  borderRadius?: number;
}

export const FamilyBranchEdge: React.FC<EdgeProps<FamilyBranchEdgeData>> = ({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition = Position.Bottom,
  targetPosition = Position.Top,
  style,
  markerStart,
  markerEnd,
  data,
  interactionWidth,
}) => {
  const borderRadius = data?.borderRadius ?? 10;
  const centerY =
    typeof data?.midY === 'number' && Number.isFinite(data.midY)
      ? data.midY
      : undefined;

  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius,
    centerY,
  });

  return (
    <BaseEdge
      id={id}
      path={edgePath}
      labelX={labelX}
      labelY={labelY}
      style={style}
      markerStart={markerStart}
      markerEnd={markerEnd}
      interactionWidth={interactionWidth}
    />
  );
};

FamilyBranchEdge.displayName = 'FamilyBranchEdge';

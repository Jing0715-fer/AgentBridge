import { useMemo } from 'react';
import type { SessionTask } from '@shared/schemas';

interface PositionedNode {
  task: SessionTask;
  layer: number;
  row: number;
  x: number;
  y: number;
}

const NODE_W = 148;
const NODE_H = 48;
const COL_GAP = 42;
const ROW_GAP = 16;
const PAD_X = 14;
const PAD_Y = 14;

function computeDagLayout(tasks: SessionTask[]): {
  nodes: PositionedNode[];
  edges: Array<{ from: PositionedNode; to: PositionedNode }>;
  width: number;
  height: number;
} {
  if (tasks.length === 0) return { nodes: [], edges: [], width: 200, height: 80 };

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const layerMap = new Map<string, number>();

  const resolveLayer = (id: string, visiting = new Set<string>()): number => {
    if (layerMap.has(id)) return layerMap.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const t = byId.get(id);
    if (!t || t.dependsOn.length === 0) {
      layerMap.set(id, 0);
      return 0;
    }
    let maxDep = -1;
    for (const depId of t.dependsOn) {
      if (byId.has(depId)) {
        maxDep = Math.max(maxDep, resolveLayer(depId, visiting));
      }
    }
    const layer = maxDep + 1;
    layerMap.set(id, layer);
    return layer;
  };

  for (const t of tasks) resolveLayer(t.id);

  const byLayer = new Map<number, SessionTask[]>();
  let maxLayer = 0;
  for (const t of tasks) {
    const l = layerMap.get(t.id) ?? 0;
    maxLayer = Math.max(maxLayer, l);
    const list = byLayer.get(l) || [];
    list.push(t);
    byLayer.set(l, list);
  }

  let maxRows = 1;
  const nodes: PositionedNode[] = [];
  const nodeById = new Map<string, PositionedNode>();

  for (let l = 0; l <= maxLayer; l += 1) {
    const colTasks = byLayer.get(l) || [];
    maxRows = Math.max(maxRows, colTasks.length);
    colTasks.forEach((task, row) => {
      const pos: PositionedNode = {
        task,
        layer: l,
        row,
        x: PAD_X + l * (NODE_W + COL_GAP),
        y: PAD_Y + row * (NODE_H + ROW_GAP),
      };
      nodes.push(pos);
      nodeById.set(task.id, pos);
    });
  }

  const edges: Array<{ from: PositionedNode; to: PositionedNode }> = [];
  for (const n of nodes) {
    for (const depId of n.task.dependsOn) {
      const src = nodeById.get(depId);
      if (src) edges.push({ from: src, to: n });
    }
  }

  const width = PAD_X * 2 + (maxLayer + 1) * NODE_W + maxLayer * COL_GAP;
  const height = PAD_Y * 2 + maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP;
  return { nodes, edges, width, height };
}

function statusStroke(status: SessionTask['status']): string {
  switch (status) {
    case 'completed':
      return 'var(--success)';
    case 'running':
      return 'var(--warning)';
    case 'failed':
      return 'var(--danger)';
    case 'skipped':
      return 'var(--fg-faint)';
    default:
      return 'var(--accent)';
  }
}

export function TaskDagGraph({
  tasks,
  onSelectTask,
}: {
  tasks: SessionTask[];
  onSelectTask?: (task: SessionTask) => void;
}) {
  const layout = useMemo(() => computeDagLayout(tasks), [tasks]);

  if (tasks.length === 0) {
    return <div className="py-4 text-center text-xs text-fg-muted">暂无子任务节点</div>;
  }

  return (
    <div data-testid="task-dag-svg" className="overflow-x-auto rounded-lg border border-line bg-canvas/80 p-1">
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block"
        role="img"
        aria-label="Task DAG 依赖拓扑图"
      >
        <defs>
          <marker id="dag-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--fg-faint)" />
          </marker>
        </defs>

        {layout.edges.map(({ from, to }, idx) => {
          const x1 = from.x + NODE_W;
          const y1 = from.y + NODE_H / 2;
          const x2 = to.x;
          const y2 = to.y + NODE_H / 2;
          const mx = (x1 + x2) / 2;
          return (
            <path
              key={idx}
              d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2 - 2} ${y2}`}
              fill="none"
              stroke="var(--line-strong)"
              strokeWidth="1.5"
              markerEnd="url(#dag-arrow)"
            />
          );
        })}

        {layout.nodes.map((n) => {
          const stroke = statusStroke(n.task.status);
          const shortTitle = n.task.title.length > 15 ? `${n.task.title.slice(0, 14)}…` : n.task.title;
          const tooltip = [
            `${n.task.id}: ${n.task.title}`,
            `负责人: @${n.task.ownerAgent} | 状态: ${n.task.status}`,
            n.task.files.length > 0 ? `文件: ${n.task.files.join(', ')}` : '',
            n.task.resultSummary ? `结果: ${n.task.resultSummary}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          return (
            <g
              key={n.task.id}
              transform={`translate(${n.x}, ${n.y})`}
              onClick={() => onSelectTask?.(n.task)}
              className="cursor-pointer"
            >
              <title>{tooltip}</title>
              <rect
                width={NODE_W}
                height={NODE_H}
                rx="8"
                fill="var(--surface)"
                stroke={stroke}
                strokeWidth={n.task.status === 'running' ? '2' : '1.25'}
              />
              <circle cx="11" cy="15" r="3.5" fill={stroke} />
              <text
                x="20"
                y="18"
                fill="var(--fg)"
                fontSize="11"
                fontWeight="600"
                fontFamily="var(--font-sans, sans-serif)"
              >
                {shortTitle}
              </text>
              <text
                x="10"
                y="36"
                fill="var(--fg-muted)"
                fontSize="10"
                fontFamily="var(--font-mono, monospace)"
              >
                {n.task.id} · @{n.task.ownerAgent}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

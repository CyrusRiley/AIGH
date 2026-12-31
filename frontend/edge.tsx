
import { useId } from 'react';
import { BaseEdge, getBezierPath } from '@xyflow/react';
import type { EdgeProps, Edge as FlowEdge } from '@xyflow/react';
import type { Edge, EdgeState } from '../contracts/model.ts';
import { edgeStateLabel } from '../contracts/model.ts';

export type ChannelEdge = FlowEdge<{ state: EdgeState; kind?: Edge['kind']; mapping?: boolean }, 'channel'>;
const kinds = { data: '数据', configuration: '配置', control: '控制' };

export function Channel({ id, data, selected, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition }: EdgeProps<ChannelEdge>) {
  const [path] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.3 });
  const mask = 'channel-' + useId().replace(/[^\w-]/g, '');
  const state = data?.state ?? 'WAITING';
  const x = Math.min(sourceX, targetX) - 180;
  const y = Math.min(sourceY, targetY) - 180;
  const label = data?.mapping ? '边界映射' : (data?.kind ? kinds[data.kind] + ' · ' : '') + edgeStateLabel[state];
  return <g className={'channel' + (selected ? ' channel--selected' : '') + (data?.mapping ? ' channel--mapping' : '')}
    data-delivery={state} data-kind={data?.kind}>
    <title>{label}</title>
    {state === 'DELIVERED' ? <path d={path} className="channel-solid" /> : <>
      <defs><mask id={mask} x={x} y={y} width={Math.abs(targetX - sourceX) + 360} height={Math.abs(targetY - sourceY) + 360}
        maskUnits="userSpaceOnUse" maskContentUnits="userSpaceOnUse" style={{ maskType: 'luminance' }}>
        <path d={path} fill="none" stroke="white" strokeWidth={6} />
        <path d={path} fill="none" stroke="black" strokeWidth={3.4} />
      </mask></defs>
      <path d={path} className="channel-rails" mask={'url(#' + mask + ')'} />
      {state === 'TRANSFERRING' && <path d={path} className="channel-current" />}
    </>}
    <BaseEdge id={id} path={path} interactionWidth={20} style={{ stroke: 'transparent' }} />
  </g>;
}

import { RoutePillView } from '../inference/StackList';
import type { RoutePill } from '../inference/stackRow';

/**
 * One model in a stack, as the chip menu and the Project tab's footer list it: the model's name and
 * its route pill, as a stack row reads in Inference (inference stack spec decision 14).
 */
export interface StackOrderRow {
  key: string;
  name: string;
  pill: RoutePill;
  /** Why it isn't used, or what Boundary knows about it: cost of a turn, else context. */
  detail: string;
}

/** A stack's models, first to last, numbered, with the first marked as the one in use. */
export function StackOrder({
  rows,
  labelledBy,
  className = '',
}: {
  rows: StackOrderRow[];
  labelledBy: string;
  className?: string;
}) {
  return (
    <ol className={`wb-inf-order ${className}`.trim()} aria-labelledby={labelledBy}>
      {rows.map((row, index) => (
        <li key={row.key} className={`wb-inf-opt${index === 0 ? ' is-on' : ''}`}>
          <span className="wb-inf-order-num" aria-hidden="true">
            {index + 1}
          </span>
          <span className="wb-inf-order-text">
            {row.name}
            <small>{row.detail}</small>
          </span>
          <RoutePillView pill={row.pill} />
        </li>
      ))}
    </ol>
  );
}

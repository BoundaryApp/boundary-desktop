/** One model in a stack, as the chip menu and the Project tab's footer list it. */
export interface StackOrderRow {
  key: string;
  label: string;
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
          <span>
            {row.label}
            <small>{row.detail}</small>
          </span>
        </li>
      ))}
    </ol>
  );
}

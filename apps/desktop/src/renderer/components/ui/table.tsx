import { cn } from "@/lib/utils"

interface CellProps {
  /** A column of numbers is set to the right, so that their digits stand under each other. */
  numeric?: boolean
  children?: React.ReactNode
}

/** The look of a cell under the names of the columns: a hairline sets its row apart from the one above. */
const CELL_LOOK = "selectable border-t border-white/[0.06] py-1.5 pl-0 pr-4 last:pr-0"

/** A small table of what the core holds. A window too narrow for it scrolls the table, and nothing around it. */
export function Table({ children }: { children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full whitespace-nowrap text-body">{children}</table>
    </div>
  )
}

/** The name of a column, over its cells. */
export function ColumnName({ numeric, children }: CellProps) {
  return (
    <th scope="col" className={cn("pb-1.5 pl-0 pr-4 pt-0 text-ui font-medium text-fg-3 last:pr-0", numeric ? "text-right" : "text-left")}>
      {children}
    </th>
  )
}

/** The name of a row, in its first cell. */
export function RowName({ children }: { children: React.ReactNode }) {
  return (
    <th scope="row" className={cn(CELL_LOOK, "text-left font-normal")}>
      {children}
    </th>
  )
}

/** One cell of a row, or with `span` one that takes the room of so many columns. */
export function Cell({ numeric, span, children }: CellProps & { span?: number }) {
  return (
    <td colSpan={span} className={cn(CELL_LOOK, numeric && "text-right tabular-nums")}>
      {children}
    </td>
  )
}

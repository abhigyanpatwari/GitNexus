import { Label, type Cell, type Row } from './schema.js';

declare global {
  namespace JSX {
    interface IntrinsicElements { section: { title: string; children?: string; } }
  }
}

type PanelProps = { cells: Row } & { compact?: boolean };
const preview = <T extends Cell,>(item?: T) => item?.text ?? 'empty';
const show = preview<Cell>;

export function Panel({ cells, compact = false }: PanelProps) {
  const [heading, ...body] = cells;
  const label = new Label();
  const title = label.format(heading.text);
  return <section title={title}>{compact ? '' : show(body[0])}</section>;
}

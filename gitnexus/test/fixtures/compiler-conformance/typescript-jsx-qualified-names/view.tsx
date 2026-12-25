import { label } from './label.js' with { purpose: 'image' };

declare global {
  namespace JSX {
    interface IntrinsicElements { 'svg:path': { title: string; children?: string; } }
  }
}
export function draw() { return <svg:path title={label()}>start &amp; end</svg:path>; }

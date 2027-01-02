import { caption } from './caption.js';

/** @param {{ 'ui:label': string, children?: string }} props */
function Badge(props) { return null; }

export function render() {
  return <Badge ui:label={caption()}>Start &amp; finish</Badge>;
}

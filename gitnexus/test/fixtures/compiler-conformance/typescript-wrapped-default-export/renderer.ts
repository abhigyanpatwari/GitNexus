import { createRenderer } from './wrappers';
function Card(): string {
  return 'renderer';
}
export default createRenderer(Card);

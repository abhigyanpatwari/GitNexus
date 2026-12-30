import { memo } from './wrappers';
function Card(): string {
  return 'const-default';
}
const Wrapped = memo(Card);
export default Wrapped;

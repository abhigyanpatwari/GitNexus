import { memo } from './wrappers';
function Card(): string {
  return 'const-alias';
}
const Wrapped = memo(Card);
export default memo(Wrapped);

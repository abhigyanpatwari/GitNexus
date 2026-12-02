import { memo } from './wrappers';
function Card(): string {
  return 'specifier-default';
}
const Wrapped = memo(Card);
export { Wrapped as default };

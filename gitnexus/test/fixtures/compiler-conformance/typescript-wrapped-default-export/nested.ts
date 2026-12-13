import { forwardRef, memo } from './wrappers';
function Card(): string {
  return 'nested';
}
export default memo(forwardRef(Card));

import { memo } from './wrappers';
function Card(): string {
  return 'satisfied';
}
export default memo(Card) satisfies () => string;

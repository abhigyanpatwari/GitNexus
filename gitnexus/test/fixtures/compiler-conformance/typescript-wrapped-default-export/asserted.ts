import { memo } from './wrappers';
function Card(): string {
  return 'asserted';
}
export default memo(Card) as typeof Card;

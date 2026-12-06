import { memo } from './wrappers';
function Card(): string {
  return 'parenthesized';
}
export default (memo(Card));

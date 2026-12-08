import { memo } from './wrappers';
function Card(): string {
  return 'plain';
}
export default memo(Card);

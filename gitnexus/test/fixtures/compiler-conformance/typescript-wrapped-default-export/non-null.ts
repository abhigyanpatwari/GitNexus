import { memo } from './wrappers';
function Card(): string {
  return 'non-null';
}
export default memo(Card)!;
